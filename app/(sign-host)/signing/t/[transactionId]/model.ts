// SPDX-License-Identifier: AGPL-3.0-or-later

// The signing page's pure parts: which state a server code leads to, what of
// the server's answer may be shown, and the ceremony itself. No React, no
// server import, so each part is tested on its own (model.test.ts).

import type { AuthenticationResponseJSON } from "@simplewebauthn/browser";

import { decideSigning, type PreparedTx } from "@/components/safe-signing/decide";
import type { HostSignResult, SigningPasskeyHandle } from "@/services/safe/action-types";
import type { TxContext } from "@/services/safe/verify/types";

import type { TxState } from "./tx-view";

/** What the page gets from the server (SignableTx without the ids it does not need). */
export type HostTx = PreparedTx & {
  key: SigningPasskeyHandle;
  // The fund's domain (Fund.domain): the only fund identity shown here.
  fundDomain: string;
  backUrl: string;
};

/**
 * Lowercased signer address -> the email of the team member whose own key
 * that address is derived from (checked on the server), and whether that
 * key was replaced since. Nothing else is shown next to an address.
 */
export type KeyEmail = { email: string; replaced: boolean };
export type KeyEmails = Record<string, KeyEmail>;

export type Problem =
  | "notFound"
  | "alreadySigned"
  | "notPending"
  | "noKey"
  | "keyElsewhere"
  | "addressMismatch"
  | "keyInvalid"
  | "unavailable"
  | "serverBlocked"
  | "network"
  | "error";

/** The page state for a SafeErrorCode (or action code) from the server. */
export function problemFor(code: string | undefined): Problem {
  switch (code) {
    case "not_found":
      return "notFound";
    case "already_signed":
      return "alreadySigned";
    case "invalid_state":
      return "notPending";
    case "passkey_missing":
      return "noKey";
    case "signing_key_elsewhere":
    case "signing_moved":
      return "keyElsewhere";
    case "address_mismatch":
      return "addressMismatch";
    case "signer_mismatch":
      return "keyInvalid";
    case "relayer_failed":
      return "unavailable";
    case "tx_mismatch":
      return "serverBlocked";
    default:
      return "error";
  }
}

/** Problems where asking again may give another answer. */
export function canRetry(p: Problem): boolean {
  return p === "unavailable" || p === "network" || p === "error";
}

/**
 * The context as shown: token symbols are dropped, since a fund's admins can
 * type them (Settings → Token). Decimals stay (read from the chain), so
 * amounts are still shown in full next to the token's contract address.
 * The browser's check uses the context as received.
 */
export function displayContext(ctx: TxContext): TxContext {
  return { ...ctx, tokens: ctx.tokens.map((t) => (t.address === null ? t : { ...t, symbol: "" })) };
}

/** The entries of `emails` whose address occurs in this transaction (its target or its calldata). */
export function emailsInTx(raw: { to: string; data: string; safeAddress: string }, emails: KeyEmails): KeyEmails {
  const to = raw.to.toLowerCase();
  const data = raw.data.toLowerCase();
  const out: KeyEmails = {};
  for (const [address, entry] of Object.entries(emails)) {
    const a = address.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(a) || a === raw.safeAddress.toLowerCase()) continue;
    if (a === to || data.includes(a.slice(2))) out[a] = entry;
  }
  return out;
}

/**
 * The labels next to addresses of this transaction: the member's email,
 * worded by `text` (which says when the key was replaced). Empty when no
 * address matches; new owners without a label are then marked unknown.
 */
export function emailLabels(
  raw: { to: string; data: string; safeAddress: string },
  emails: KeyEmails,
  text: (e: KeyEmail) => string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [address, entry] of Object.entries(emailsInTx(raw, emails))) out[address] = text(entry);
  return out;
}

export type SignOutcome =
  | { kind: "result"; res: HostSignResult }
  | { kind: "ceremonyFailed"; error: unknown }
  | { kind: "network" };

/**
 * Sign the challenge the browser computed (decide.ts: from the hash of the
 * raw fields, never the server's hash) with the key the server named, then
 * hand the assertion over. The ceremony starts before the first await, inside
 * the click's user gesture (Safari).
 */
export async function signOnHost(a: {
  tx: HostTx;
  challenge: string;
  assert: (key: SigningPasskeyHandle, challenge: string) => Promise<AuthenticationResponseJSON>;
  submit: (input: { transactionId: string; response: AuthenticationResponseJSON }) => Promise<HostSignResult>;
}): Promise<SignOutcome> {
  const ceremony = a.assert(a.tx.key, a.challenge);
  let response: AuthenticationResponseJSON;
  try {
    response = await ceremony;
  } catch (error) {
    return { kind: "ceremonyFailed", error };
  }
  try {
    return { kind: "result", res: await a.submit({ transactionId: a.tx.transactionId, response }) };
  } catch {
    return { kind: "network" };
  }
}

/** The browser's own decision on the server's answer. */
export function decide(transactionId: string, tx: HostTx): TxState {
  // `shown`: only the id in the address bar. The summary the check runs
  // against comes with the answer; the fields must decode to it.
  const decision = decideSigning({ prepared: tx, shown: { transactionId } });
  return decision.ok
    ? { kind: "ready", tx, decision, signing: false, notice: null }
    : { kind: "blocked", tx, decision };
}

