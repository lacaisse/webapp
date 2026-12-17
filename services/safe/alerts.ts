// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Safe activity notices to the fund's staff (Email rows of type SAFE_ALERT).
// notifySafe never throws and schedules its work with after(), so a caller
// can fire it from any write path. Outside a request scope (where after()
// throws) the work starts right away without being awaited.
//
// Recipients: the fund's OWNERs, plus the team members who own the Safe (or
// hold one of its external keys), or for key events the key's holder.
//
// One Email row per event and recipient, idempotencyKey
// `SAFE_ALERT:<event>:<ref>:to:<email>`:
//   safe_created             <safeId>
//   proposed, executed       <transactionId>
//   signed                   <transactionId>.<signatures so far>
//   owners_changed           <safeId>.<hash of owners + threshold>.<previous row>
//   key_registered/replaced  <signerId>
//   config_drift             <safeId>.<hash of the warning>.<UTC day>, or the
//                            caller's ref (address confirmation texts)
//
// Transaction facts come from the decoded raw fields (services/safe/verify),
// never from the stored summary. When they cannot be confirmed the mail says
// so and shows the raw recipient, value and safeTxHash.

import { createHash } from "node:crypto";

import { getTranslations } from "next-intl/server";
import { after } from "next/server";
import { formatUnits } from "viem";
import * as chains from "viem/chains";

import { prisma } from "@/services/db/prisma";
import { sendSafeAlert } from "@/services/email/transactional";
import { getFundUrl } from "@/services/fund/host";
import {
  explorerTxUrl,
  safeWalletUrl,
} from "@/services/safe/config";
import type { Address, Hex, SafeTxSummary } from "@/services/safe/types";
import { txContextFor } from "@/services/safe/verify/context";
import {
  checkSafeTx,
  type DecodedCall,
  type TxContext,
} from "@/services/safe/verify/types";

export type SafeAlert = { fundId: string; safeId?: string; actorUserId?: string } & (
  | { event: "safe_created" }
  | { event: "proposed" | "signed" | "executed"; transactionId: string }
  | { event: "owners_changed"; owners: Address[]; threshold: number; source: "app" | "sync"; ref: string }
  | { event: "key_registered" | "key_replaced"; signerId: string }
  // `topic` picks the address texts instead of the drift ones; `ref` replaces
  // the daily dedup (one mail per ref and recipient, ever).
  | {
      event: "config_drift";
      warning: string;
      topic?: "address_unconfirmed" | "address_confirmed";
      ref?: string;
    }
);

export function notifySafe(a: SafeAlert): void {
  const at = new Date();
  // `canWait`: only work that runs after the response may pause.
  const run = async (canWait: boolean) => {
    try {
      await deliver(a, at, canWait);
    } catch (e) {
      console.error("[safe.alerts] failed", a.event, a.fundId, e);
    }
  };
  try {
    after(() => run(true));
  } catch {
    void run(false);
  }
}

type Translate = (key: string, values?: Record<string, string | number>) => string;

// Everything the text needs, loaded once for all recipients.
type Facts = {
  safe: { id: string; name: string; address: string; chainId: number } | null;
  actor: string | null;
  keyHolder: string | null;
  owners: { address: string; label: string | null }[];
  threshold: number | null;
  warning: string | null;
  tx: TxFacts | null;
};

type TxFacts = {
  safeTxHash: string;
  nonce: number;
  to: string;
  value: string;
  txHash: string | null;
  calls: DecodedCall[] | null; // null = not confirmed
  tokens: TxContext["tokens"];
};

async function deliver(a: SafeAlert, at: Date, canWait: boolean): Promise<void> {
  const fund = await prisma.fund.findUnique({
    where: { id: a.fundId },
    select: { name: true, domain: true, primaryColor: true, logoUrl: true, timezone: true },
  });
  if (!fund) return;

  const loaded = await loadFacts(a, canWait);
  if (!loaded) return;
  const { facts, ref, userIds } = loaded;

  const staff = await prisma.fundMember.findMany({
    where: {
      fundId: a.fundId,
      OR: [{ role: "OWNER" }, { userId: { in: userIds } }],
    },
    select: { user: { select: { email: true } } },
  });
  const recipients = [
    ...new Set(staff.map((s) => s.user.email?.toLowerCase()).filter(Boolean) as string[]),
  ];

  const branding = { name: fund.name, primaryColor: fund.primaryColor, logoUrl: fund.logoUrl };
  for (const to of recipients) {
    try {
      const key = ref !== null ? ref : await ownersRef(a, to);
      if (key === null) continue;
      const emailId = await queueEmail({
        fundId: a.fundId,
        toEmail: to,
        idempotencyKey: `SAFE_ALERT:${a.event}:${key}:to:${to}`,
      });
      if (!emailId) continue; // already queued for this event
      await sendSafeAlert({
        emailId,
        toEmail: to,
        fund: branding,
        compose: (locale) => compose(a, facts, fund, at, locale),
      });
    } catch (e) {
      console.error("[safe.alerts] email failed", a.event, a.fundId, e);
    }
  }
}

// The event's facts, its dedup ref (null = per recipient, see ownersRef) and
// the users to tell besides the fund's OWNERs. Null = nothing to send.
async function loadFacts(
  a: SafeAlert,
  canWait: boolean,
): Promise<{ facts: Facts; ref: string | null; userIds: string[] } | null> {
  const facts: Facts = {
    safe: null,
    actor: a.actorUserId ? await userName(a.actorUserId) : null,
    keyHolder: null,
    owners: [],
    threshold: null,
    warning: null,
    tx: null,
  };

  if (a.event === "key_registered" || a.event === "key_replaced") {
    const signer = await prisma.fundPasskeySigner.findFirst({
      where: { id: a.signerId, fundId: a.fundId },
      select: { userId: true },
    });
    if (!signer) return null;
    facts.keyHolder = await userName(signer.userId);
    return { facts, ref: a.signerId, userIds: [signer.userId] };
  }

  let safeId = a.safeId;
  let ref: string | null = null;

  if (a.event === "proposed" || a.event === "signed" || a.event === "executed") {
    const tx = await prisma.fundSafeTransaction.findFirst({
      where: { id: a.transactionId, safe: { fundId: a.fundId } },
      select: {
        safeId: true,
        kind: true,
        nonce: true,
        to: true,
        value: true,
        data: true,
        operation: true,
        safeTxHash: true,
        summary: true,
        status: true,
        txHash: true,
        conversionId: true,
        safe: { select: { address: true, chainId: true } },
      },
    });
    if (!tx) return null;
    ref = a.transactionId;
    if (a.event === "signed") {
      // Counted before any wait, so a later signature keeps its own notice.
      const count = await prisma.fundSafeSignature.count({
        where: { transactionId: a.transactionId },
      });
      ref = `${a.transactionId}.${count}`;
      // The signature that reached the threshold executes at once: the
      // "executed" notice covers it, but only if the execution succeeds.
      const status = await settledStatus(a.fundId, a.transactionId, tx.status, canWait);
      if (status === "EXECUTED") return null;
    }
    safeId = tx.safeId;
    const confirmed = await confirm(a.fundId, tx);
    facts.tx = {
      safeTxHash: tx.safeTxHash,
      nonce: tx.nonce,
      to: tx.to,
      value: tx.value,
      txHash: tx.txHash,
      ...confirmed,
    };
  }

  if (!safeId) return null;
  const safe = await prisma.fundSafe.findFirst({
    where: { id: safeId, fundId: a.fundId },
    select: { id: true, name: true, address: true, chainId: true, threshold: true },
  });
  if (!safe) return null;
  facts.safe = safe;
  facts.threshold = safe.threshold;

  // After an owner change, someone just removed is told as well.
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await prisma.fundSafeOwner.findMany({
    where: {
      safeId: safe.id,
      ...(a.event === "owners_changed"
        ? { OR: [{ removedAt: null }, { removedAt: { gte: since } }] }
        : { removedAt: null }),
    },
    select: {
      address: true,
      label: true,
      holderName: true,
      holderUserId: true,
      removedAt: true,
      passkey: { select: { userId: true, user: { select: { name: true, email: true } } } },
      signer: { select: { userId: true, user: { select: { name: true, email: true } } } },
    },
  });
  const userIds = rows
    .flatMap((r) => [r.passkey?.userId, r.signer?.userId, r.holderUserId])
    .filter((id): id is string => Boolean(id));
  const nameOf = (address: string): string | null => {
    const r = rows.find((o) => o.address.toLowerCase() === address.toLowerCase());
    if (!r) return null;
    const user = r.passkey?.user ?? r.signer?.user;
    return user?.name || user?.email || r.label || r.holderName || null;
  };

  if (a.event === "owners_changed") {
    facts.owners = a.owners.map((address) => ({ address, label: nameOf(address) }));
    facts.threshold = a.threshold;
  } else {
    facts.owners = rows
      .filter((r) => !r.removedAt)
      .map((r) => ({ address: r.address, label: nameOf(r.address) }));
  }

  if (a.event === "safe_created") ref = safe.id;
  if (a.event === "config_drift") {
    facts.warning = a.warning || null;
    ref = a.ref ?? `${safe.id}.${hash(a.warning)}.${new Date().toISOString().slice(0, 10)}`;
  }

  return { facts, ref, userIds };
}

// Pauses between re-reads of an executing transaction: 20 s in total.
const EXECUTING_WAITS_MS = [2_000, 3_000, 5_000, 10_000];

async function settledStatus(
  fundId: string,
  transactionId: string,
  status: string,
  canWait: boolean,
): Promise<string> {
  if (!canWait) return status;
  for (const ms of EXECUTING_WAITS_MS) {
    if (status !== "EXECUTING") break;
    await new Promise((resolve) => setTimeout(resolve, ms));
    const row = await prisma.fundSafeTransaction.findFirst({
      where: { id: transactionId, safe: { fundId } },
      select: { status: true },
    });
    if (!row) break;
    status = row.status;
  }
  return status;
}

// "owners_changed" is announced once per new state: the app and the sync may
// both report the same change. The previous row is part of the key, so a later
// return to an earlier set of owners is announced again.
async function ownersRef(a: SafeAlert, to: string): Promise<string | null> {
  if (a.event !== "owners_changed") return null;
  const state = hash(`${a.owners.map((o) => o.toLowerCase()).sort().join(",")}:${a.threshold}`);
  const previous = await prisma.email.findFirst({
    where: {
      fundId: a.fundId,
      type: "SAFE_ALERT",
      toEmail: to,
      idempotencyKey: { startsWith: `SAFE_ALERT:owners_changed:${a.safeId}.` },
    },
    orderBy: { queuedAt: "desc" },
    select: { id: true, idempotencyKey: true },
  });
  if (previous?.idempotencyKey.includes(`.${state}.`)) return null;
  return `${a.safeId}.${state}.${previous?.id ?? "first"}`;
}

async function confirm(
  fundId: string,
  tx: {
    kind: Parameters<typeof checkSafeTx>[0]["kind"];
    nonce: number;
    to: string;
    value: string;
    data: string;
    operation: number;
    safeTxHash: string;
    summary: unknown;
    conversionId: string | null;
    safe: { address: string; chainId: number };
  },
): Promise<{ calls: DecodedCall[] | null; tokens: TxContext["tokens"] }> {
  try {
    const ctx = await txContextFor({
      fundId,
      chainId: tx.safe.chainId,
      conversionId: tx.conversionId,
    });
    const check = checkSafeTx({
      raw: {
        chainId: tx.safe.chainId,
        safeAddress: tx.safe.address as Address,
        to: tx.to as Address,
        value: tx.value,
        data: tx.data as Hex,
        operation: tx.operation as 0 | 1,
        nonce: tx.nonce,
      },
      safeTxHash: tx.safeTxHash as Hex,
      kind: tx.kind,
      summary: tx.summary as SafeTxSummary,
      ctx,
    });
    if (check.ok) return { calls: check.decoded.calls, tokens: ctx.tokens };
  } catch (e) {
    console.warn("[safe.alerts] transaction check failed", tx.safeTxHash, e);
  }
  return { calls: null, tokens: [] };
}

async function userName(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true },
  });
  return user?.name || user?.email || null;
}

async function queueEmail(data: {
  fundId: string;
  toEmail: string;
  idempotencyKey: string;
}): Promise<string | null> {
  try {
    const row = await prisma.email.create({
      data: { ...data, type: "SAFE_ALERT", subject: "Safe" },
      select: { id: true },
    });
    return row.id;
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") return null;
    throw e;
  }
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// Text somebody typed (names, labels): kept on one line, so it cannot start a
// paragraph of its own, and altered just enough that mail clients do not turn
// it into a link or an address.
export function plainText(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim()
    .slice(0, 120)
    .replace(/:\/\//g, ":​/​/")
    .replace(/(?<=\p{L})\.(?=[\p{L}\p{N}])|(?<=\p{N})\.(?=\p{L})/gu, "․")
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)/g, "$1․$2․$3․$4")
    .replace(/@/g, "＠");
}

function chainName(chainId: number): string {
  const chain = Object.values(chains).find(
    (c) => typeof c === "object" && "id" in c && c.id === chainId,
  );
  return chain ? (chain as { name: string }).name : `chain ${chainId}`;
}

function tokenAmount(tokens: TxContext["tokens"], address: string | null, units: string) {
  const token = tokens.find(
    (t) => (t.address?.toLowerCase() ?? null) === (address?.toLowerCase() ?? null),
  );
  return token
    ? { amount: formatUnits(BigInt(units), token.decimals), symbol: plainText(token.symbol) }
    : null;
}

function describeCall(t: Translate, call: DecodedCall, tx: TxFacts): string {
  const coin = (units: string) => formatUnits(BigInt(units), 18);
  switch (call.type) {
    case "native_transfer": {
      const a = tokenAmount(tx.tokens, null, call.value);
      return a
        ? t("call.transfer", { ...a, to: call.to })
        : t("call.transferNative", { amount: coin(call.value), to: call.to });
    }
    case "erc20_transfer": {
      const a = tokenAmount(tx.tokens, call.token, call.units);
      return a
        ? t("call.transfer", { ...a, to: call.to })
        : t("call.transferUnknown", { units: call.units, token: call.token, to: call.to });
    }
    case "erc20_approve": {
      const a = tokenAmount(tx.tokens, call.token, call.units);
      return a
        ? t("call.approve", { ...a, spender: call.spender })
        : t("call.approveUnknown", { units: call.units, token: call.token, spender: call.spender });
    }
    case "add_owner":
      return t("call.addOwner", { owner: call.owner, threshold: call.threshold });
    case "remove_owner":
      return t("call.removeOwner", { owner: call.owner, threshold: call.threshold });
    case "swap_owner":
      return t("call.swapOwner", { oldOwner: call.oldOwner, newOwner: call.newOwner });
    case "change_threshold":
      return t("call.changeThreshold", { threshold: call.threshold });
    case "reject":
      return t("call.reject", { nonce: tx.nonce });
    case "cow_presign":
      return t("call.cowPresign", { uid: call.uid });
    case "wxdai_withdraw":
      return t("call.unwrap", { amount: coin(call.units) });
    case "wxdai_deposit":
      return t("call.wrap", { amount: coin(call.value) });
    case "bread_mint":
      return t("call.breadMint", { amount: coin(call.value), receiver: call.receiver });
    case "bread_burn":
      return t("call.breadBurn", { amount: coin(call.units), receiver: call.receiver });
    case "unknown":
      return t("call.unknown", { to: call.to });
  }
}

// Paragraphs are separated by blank lines; a paragraph indented by two spaces
// renders as a value box, a bare URL as a link (services/email/template.tsx).
async function compose(
  a: SafeAlert,
  facts: Facts,
  fund: { name: string; domain: string; timezone: string },
  at: Date,
  locale: string,
): Promise<{ subject: string; text: string }> {
  const t = (await getTranslations({
    locale,
    namespace: "fund.emails.safeAlert",
  })) as unknown as Translate;
  const box = (lines: string[]) => lines.map((l) => `  ${l}`).join("\n");
  const fundName = plainText(fund.name);
  const safe = facts.safe;
  const safeName = safe ? plainText(safe.name) : "";
  const event = a.event;
  // The texts: event.<event>, or event.config_drift.<topic>.
  const texts = a.event === "config_drift" && a.topic ? `config_drift.${a.topic}` : event;

  const when = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: fund.timezone,
    timeZoneName: "short",
  }).format(at);

  const about: string[] = [];
  if (safe) {
    about.push(t("field.safe", { value: safeName }));
    about.push(t("field.address", { value: safe.address }));
    about.push(t("field.network", { value: chainName(safe.chainId) }));
  }
  if (facts.keyHolder) about.push(t("field.keyHolder", { value: plainText(facts.keyHolder) }));
  about.push(
    facts.actor
      ? t("field.by", { value: plainText(facts.actor) })
      : t("field.byUnknown"),
  );
  about.push(t("field.when", { value: when }));

  const parts = [
    t(`event.${texts}.intro`, { fundName, safeName, address: safe?.address ?? "" }),
    box(about),
  ];

  if (facts.tx) {
    const tx = facts.tx;
    if (tx.calls) {
      parts.push(t("confirmed"));
      parts.push(
        box([
          ...tx.calls.map((c) => describeCall(t, c, tx)),
          t("field.hash", { value: tx.safeTxHash }),
        ]),
      );
    } else {
      parts.push(t("unconfirmed"));
      parts.push(
        box([
          t("field.rawTo", { value: tx.to }),
          t("field.rawValue", { value: tx.value }),
          t("field.hash", { value: tx.safeTxHash }),
        ]),
      );
    }
  }

  if (event === "safe_created" || event === "owners_changed") {
    parts.push(
      box([
        t("field.threshold", { value: facts.threshold ?? 0 }),
        ...facts.owners.map((o) =>
          o.label
            ? t("field.ownerNamed", { value: o.address, name: plainText(o.label) })
            : t("field.owner", { value: o.address }),
        ),
      ]),
    );
  }
  if (facts.warning) parts.push(box([plainText(facts.warning)]));

  const base = getFundUrl(fund.domain);
  if (safe) {
    parts.push(t("link.app"), `${base}/accounts/safes/${safe.id}`);
    // An unconfirmed address is compared in a Safe{Wallet} opened directly:
    // no link built from that very address.
    const unconfirmed = a.event === "config_drift" && a.topic === "address_unconfirmed";
    const wallet = unconfirmed ? null : walletUrl(safe.chainId, safe.address);
    if (wallet) parts.push(t("link.wallet"), wallet);
  } else {
    // Key events have no Safe: the signing-passkey card is on the accounts page.
    parts.push(t("link.app"), `${base}/accounts`);
  }
  if (event === "executed" && safe && facts.tx?.txHash) {
    parts.push(t("link.explorer"), explorerTxUrl(safe.chainId, facts.tx.txHash));
  }

  parts.push(t(`event.${texts}.notYou`));

  return {
    subject: safe
      ? t(`event.${texts}.subject`, { fundName, safeName })
      : t(`event.${texts}.subject`, { fundName }),
    text: parts.join("\n\n"),
  };
}

function walletUrl(chainId: number, address: string): string | null {
  try {
    return safeWalletUrl(chainId, address);
  } catch {
    return null; // no Safe{Wallet} for this chain
  }
}
