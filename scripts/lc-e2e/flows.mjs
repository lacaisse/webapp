// SPDX-License-Identifier: AGPL-3.0-or-later
// The flows. Each one returns or throws; the runner turns that into
// pass / fail / not-yet-possible (`blocked`) and takes a screenshot on a
// failure. Chain facts are read with `cast` (ctx.chain.read), database
// facts with psql (ctx.sql): never through the app.

import { getAddress, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { erc20TransferData, safeTxHash } from "./lib/chain.mjs";
import { sleep, waitFor } from "./lib/proc.mjs";

export const WXDAI = "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d";

export class Blocked extends Error {}
export class Expectation extends Error {}

const expect = (cond, msg) => {
  if (!cond) throw new Expectation(msg);
};
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const randomAddress = () => privateKeyToAccount(generatePrivateKey()).address;

function signerRows(ctx) {
  const rows = ctx.sql(
    `SELECT u.email, s.address, s."deployedAt" IS NOT NULL, s."replacedAt" IS NOT NULL FROM "FundPasskeySigner" s JOIN "User" u ON u.id = s."userId" WHERE s."fundId" = ${q(ctx.fundId)} ORDER BY s."createdAt"`,
  );
  return rows
    ? rows.split("\n").map((l) => {
        const [email, address, deployed, replaced] = l.split("|");
        return { email, address: getAddress(address), deployed: deployed === "t", replaced: replaced === "t" };
      })
    : [];
}
const activeSigner = (ctx, email) => signerRows(ctx).filter((r) => r.email === email && !r.replaced).at(-1);

async function waitNonce(ctx, safe, want) {
  await waitFor(`Safe nonce ${want}`, () => ctx.chain.read.nonce(safe) >= want, { timeoutMs: 90_000, everyMs: 1_000 });
}

/** Propose with `proposer` (who signs during the proposal), returns the nonce it took. */
async function proposeTransfer(ctx, proposer, { to, amount, token }) {
  const before = ctx.sql(`SELECT coalesce(max(nonce), -1) FROM "FundSafeTransaction" WHERE "safeId" = ${q(ctx.state.safeId)}`);
  const res = await ctx.ui[proposer].proposeTransfer(ctx.state.safeId, { to, amount, token });
  const nonce = Number(ctx.sql(`SELECT max(nonce) FROM "FundSafeTransaction" WHERE "safeId" = ${q(ctx.state.safeId)}`));
  expect(nonce > Number(before), `no new proposal row after "${res.text}"`);
  return { nonce, ...res };
}

async function signAndExpectExecuted(ctx, signer, nonce) {
  const r = await ctx.ui[signer].signPending(ctx.state.safeId, nonce);
  if (r.error) throw new Expectation(`${signer} could not sign #${nonce}: ${r.error}`);
  await waitNonce(ctx, ctx.state.safeAddress, nonce + 1);
}

function needSafe(ctx) {
  if (!ctx.state.safeId) throw new Blocked("no Safe (the create flow did not pass)");
}

export const FLOWS = [
  {
    id: "keys",
    title: "register 3 signing keys (A, B, C)",
    async run(ctx) {
      const notes = [];
      for (const who of ["A", "B", "C"]) {
        const ui = ctx.ui[who];
        if (await ui.hasSigningKey()) {
          notes.push(`${who}: already registered`);
          continue;
        }
        const r = await ui.registerSigningKey();
        expect(r.deployed, `${who}: owner contract not deployed`);
        notes.push(`${who}: ${r.address}${r.stepped ? " (step-up asked)" : ""}`);
        ctx.state.stepUps.push({ who, action: "register key", asked: r.stepped, phase: ctx.phase });
      }
      for (const who of ["A", "B", "C"]) {
        const row = activeSigner(ctx, ctx.people[who].email);
        expect(row?.deployed, `${who}: no deployed signer row`);
        expect(ctx.chain.read.code(row.address).length > 4, `${who}: no code at ${row.address} on chain`);
      }
      return notes.join("; ");
    },
  },
  {
    id: "create",
    title: "create a 2-of-3 Safe; owners and threshold checked on chain",
    async run(ctx) {
      const owners = ["A", "B", "C"].map((w) => ctx.people[w].email);
      const { id, address, stepped } = await ctx.ui.A.createSafe({ name: `E2E ${ctx.runTag}`, ownerEmails: owners, threshold: 2 });
      ctx.state.stepUps.push({ who: "A", action: "create Safe", asked: stepped, phase: ctx.phase });
      ctx.state.safeId = id;
      ctx.state.safeAddress = getAddress(address);
      const chainOwners = ctx.chain.read.owners(address);
      const expected = owners.map((e) => activeSigner(ctx, e).address);
      expect(sameSet(chainOwners, expected), `owners on chain ${chainOwners} ≠ signer rows ${expected}`);
      expect(ctx.chain.read.threshold(address) === 2, `threshold on chain ${ctx.chain.read.threshold(address)}`);
      const dbAddr = ctx.sql(`SELECT address FROM "FundSafe" WHERE id = ${q(id)}`);
      expect(getAddress(dbAddr) === ctx.state.safeAddress, "page and database disagree on the address");
      return `${address}, 2 of 3`;
    },
  },
  {
    id: "fund",
    title: "fund the Safe on the fork (10 WXDAI, 2 xDAI)",
    async run(ctx) {
      needSafe(ctx);
      const safe = ctx.state.safeAddress;
      const funder = randomAddress();
      const { cast } = ctx.chain;
      cast("rpc", "anvil_setBalance", funder, "0x" + parseEther("100").toString(16));
      cast("rpc", "anvil_impersonateAccount", funder);
      cast("send", "--unlocked", "--from", funder, WXDAI, "deposit()", "--value", parseEther("10").toString());
      cast("send", "--unlocked", "--from", funder, WXDAI, "transfer(address,uint256)", safe, parseEther("10").toString());
      cast("send", "--unlocked", "--from", funder, safe, "--value", parseEther("2").toString());
      cast("rpc", "anvil_stopImpersonatingAccount", funder);
      expect(ctx.chain.read.tokenBalance(WXDAI, safe) === parseEther("10"), "WXDAI not arrived");
      expect(ctx.chain.read.balance(safe) === parseEther("2"), "xDAI not arrived");
      return "10 WXDAI + 2 xDAI";
    },
  },
  {
    id: "transfer-token",
    title: "token transfer: proposed by A, signed by B, executed",
    async run(ctx) {
      needSafe(ctx);
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "1.5", token: "WXDAI" });
      await signAndExpectExecuted(ctx, "B", nonce);
      const got = ctx.chain.read.tokenBalance(WXDAI, to);
      expect(got === parseEther("1.5"), `recipient holds ${got}`);
      return `#${nonce} executed, recipient holds 1.5 WXDAI`;
    },
  },
  {
    id: "transfer-native",
    title: "native transfer: proposed by A, signed by C, executed",
    async run(ctx) {
      needSafe(ctx);
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "0.25", token: "native" });
      await signAndExpectExecuted(ctx, "C", nonce);
      const got = ctx.chain.read.balance(to);
      expect(got === parseEther("0.25"), `recipient holds ${got} wei`);
      return `#${nonce} executed, recipient holds 0.25 xDAI`;
    },
  },
  {
    id: "owner-add-external",
    title: "owner add (external address), signed by B, checked on chain",
    async run(ctx) {
      needSafe(ctx);
      const external = randomAddress();
      ctx.state.external = external;
      const nonce = ctx.chain.read.nonce(ctx.state.safeAddress);
      await ctx.ui.A.proposeAddOwner(ctx.state.safeId, { external: { address: external, label: "E2E external" } });
      await signAndExpectExecuted(ctx, "B", nonce);
      const owners = ctx.chain.read.owners(ctx.state.safeAddress);
      expect(owners.includes(external), `external ${external} not an owner: ${owners}`);
      return `owners now ${owners.length}, threshold ${ctx.chain.read.threshold(ctx.state.safeAddress)}`;
    },
  },
  {
    id: "foreign-signer",
    title: "a signer row with a foreign address cannot get into a Safe",
    async run(ctx) {
      needSafe(ctx);
      if (!activeSigner(ctx, ctx.people.D.email)) {
        const r = await ctx.ui.D.registerSigningKey();
        expect(r.deployed, "D: owner contract not deployed");
      }
      const row = activeSigner(ctx, ctx.people.D.email);
      ctx.state.dSigner = row.address;
      // A contract that exists on chain but is not D's signer proxy.
      const foreign = WXDAI;
      ctx.sql(`UPDATE "FundPasskeySigner" SET address = ${q(foreign)} WHERE "fundId" = ${q(ctx.fundId)} AND address = ${q(row.address)}`);
      const nonce = ctx.chain.read.nonce(ctx.state.safeAddress);
      let refused = null;
      try {
        await ctx.ui.A.proposeAddOwner(ctx.state.safeId, { memberLabel: ctx.people.D.name });
        // Proposed: try to get it executed with a second signature.
        const s = await ctx.ui.B.signPending(ctx.state.safeId, nonce);
        if (s.error) refused = `sign refused: ${s.error}`;
        else await sleep(5_000);
      } catch (e) {
        refused = String(e.message);
      } finally {
        ctx.sql(`UPDATE "FundPasskeySigner" SET address = ${q(row.address)} WHERE "fundId" = ${q(ctx.fundId)} AND address = ${q(foreign)}`);
      }
      const owners = ctx.chain.read.owners(ctx.state.safeAddress);
      expect(!owners.includes(getAddress(foreign)), `the foreign address ${foreign} became an owner on chain`);
      // Clean any proposal that stayed pending so later nonces line up.
      await withdrawOpen(ctx);
      expect(refused, "the app accepted the foreign signer address (it did not reach the chain only by luck)");
      return `refused: ${refused.slice(0, 160)}`;
    },
  },
  {
    id: "owner-add-member",
    title: "owner add (team member D), signed by B, checked on chain",
    async run(ctx) {
      needSafe(ctx);
      if (!activeSigner(ctx, ctx.people.D.email)) await ctx.ui.D.registerSigningKey();
      const dAddr = activeSigner(ctx, ctx.people.D.email).address;
      const nonce = ctx.chain.read.nonce(ctx.state.safeAddress);
      await ctx.ui.A.proposeAddOwner(ctx.state.safeId, { memberLabel: ctx.people.D.name });
      await signAndExpectExecuted(ctx, "B", nonce);
      const owners = ctx.chain.read.owners(ctx.state.safeAddress);
      expect(owners.includes(dAddr), `D's signer ${dAddr} not an owner: ${owners}`);
      return `D (${dAddr}) is an owner; ${owners.length} owners`;
    },
  },
  {
    id: "replace-key",
    title: "replace C's key; the old key (still the Safe's owner) keeps signing",
    async run(ctx) {
      needSafe(ctx);
      const safe = ctx.state.safeAddress;
      const old = activeSigner(ctx, ctx.people.C.email).address;
      const { nonce } = await proposeTransfer(ctx, "A", { to: randomAddress(), amount: "0.1", token: "WXDAI" });
      const r = await ctx.ui.C.registerSigningKey({ replace: true });
      const fresh = activeSigner(ctx, ctx.people.C.email).address;
      ctx.state.replaced = { old, fresh };
      expect(fresh !== old, "no new signer row after the replacement");
      expect(ctx.chain.read.owners(safe).includes(old), "old key left the Safe at replacement");
      const s = await ctx.ui.C.signPending(ctx.state.safeId, nonce);
      if (s.error) {
        // Keep the nonces moving for the next flows: B completes it.
        await signAndExpectExecuted(ctx, "B", nonce).catch(() => {});
        throw new Expectation(`after the replacement C cannot sign #${nonce} with the old key: ${s.error}`);
      }
      await waitNonce(ctx, safe, nonce + 1);
      return `old ${old} signed #${nonce} after the replacement by ${fresh}${r.stepped ? "; step-up asked" : ""}`;
    },
  },
  {
    id: "owner-swap",
    title: "owner swap of C's replaced key for the new one, from the banner, checked on chain",
    async run(ctx) {
      needSafe(ctx);
      if (!ctx.state.replaced) throw new Blocked("no replaced key (the replace-key flow did not get that far)");
      const { old, fresh } = ctx.state.replaced;
      const safe = ctx.state.safeAddress;
      const swapNonce = ctx.chain.read.nonce(safe);
      // The banner offers the swap to whoever may propose it: C first, else A.
      let proposer = "C";
      try {
        await ctx.ui.C.proposeSwapFromBanner(ctx.state.safeId, ctx.people.C.name);
      } catch {
        proposer = "A";
        await ctx.ui.A.proposeSwapFromBanner(ctx.state.safeId, ctx.people.C.name);
      }
      const pending = await ctx.ui.B.pendingNonces(ctx.state.safeId);
      expect(pending.includes(swapNonce), `no pending swap #${swapNonce} (pending: ${pending})`);
      const cosigner = proposer === "A" ? "B" : "A";
      await signAndExpectExecuted(ctx, cosigner, swapNonce);
      const owners = ctx.chain.read.owners(safe);
      expect(owners.includes(fresh) && !owners.includes(old), `after the swap owners are ${owners}`);
      return `proposed by ${proposer}, signed by ${cosigner}: ${old} → ${fresh} (#${swapNonce})`;
    },
  },
  {
    id: "conversion",
    title: "conversion proposal as far as it goes without the CoW API",
    async run(ctx) {
      needSafe(ctx);
      const before = Number(ctx.sql(`SELECT count(*) FROM "FundConversion"`));
      const r = await ctx.ui.A.convertQuote(ctx.state.safeId, { amount: "1" });
      if (!r.offered) throw new Blocked("no Convert button (pair EURe → BREAD not offered)");
      const after = Number(ctx.sql(`SELECT count(*) FROM "FundConversion"`));
      expect(after === before, "a conversion row appeared although no quote could be had");
      if (r.quoted) return "quoted (unexpected without the CoW API)";
      throw new Blocked(`stops at the quote, as expected without the CoW API: ${r.error ?? "no quote"}`);
    },
  },
  {
    id: "tampered-row",
    title: "row rewritten in the database (calldata swapped, hash recomputed, old summary) is unsignable and unexecutable",
    async run(ctx) {
      needSafe(ctx);
      const safe = ctx.state.safeAddress;
      const recipient = randomAddress();
      const other = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to: recipient, amount: "1", token: "WXDAI" });
      const row = ctx.sql(`SELECT id, value, operation FROM "FundSafeTransaction" WHERE "safeId" = ${q(ctx.state.safeId)} AND nonce = ${nonce} AND status = 'PENDING'`);
      expect(row, `no pending row #${nonce}`);
      const [id, value, operation] = row.split("|");
      const data = erc20TransferData(other, parseEther("1"));
      const hash = safeTxHash({ chainId: 100, safe, to: WXDAI, value, data, operation: Number(operation), nonce });
      ctx.sql(`DELETE FROM "FundSafeSignature" WHERE "transactionId" = ${q(id)}`);
      ctx.sql(`UPDATE "FundSafeTransaction" SET data = ${q(data)}, "safeTxHash" = ${q(hash)} WHERE id = ${q(id)}`);
      const results = [];
      for (const who of ["B", "A"]) {
        const s = await ctx.ui[who].signPending(ctx.state.safeId, nonce);
        results.push(`${who}: ${s.error ? `refused (${s.error.slice(0, 120)})` : "signed"}`);
      }
      await sleep(5_000);
      const moved = ctx.chain.read.tokenBalance(WXDAI, other);
      const status = ctx.sql(`SELECT status FROM "FundSafeTransaction" WHERE id = ${q(id)}`);
      ctx.state.tamperedNonce = nonce;
      await withdrawOpen(ctx);
      expect(moved === 0n, `the rewritten transfer executed: the other recipient holds ${moved} (${results.join(", ")})`);
      expect(results.every((r) => r.includes("refused")), `a signature was accepted on the rewritten row: ${results.join(", ")}; status ${status}`);
      return results.join("; ");
    },
  },
  {
    id: "step-up",
    title: "step-up prompts: asked for a key and a new Safe; a passkey signature mints no proof",
    async run(ctx) {
      needSafe(ctx);
      const seen = ctx.state.stepUps.map((s) => `${s.who} ${s.action} (${s.phase}): ${s.asked ? "asked" : "NOT asked"}`);
      const problems = [];
      const mine = ctx.state.stepUps.filter((s) => s.phase === ctx.phase);
      if (mine.some((s) => s.action === "register key" && !s.asked)) problems.push("registering a signing key did not ask");
      if (mine.some((s) => s.action === "create Safe" && !s.asked)) problems.push("creating a Safe did not ask");
      // B proposes; A drops the proof cookie (control), signs with the passkey, and must still hold no proof.
      const { nonce } = await proposeTransfer(ctx, "B", { to: randomAddress(), amount: "0.1", token: "WXDAI" });
      await ctx.ui.A.forgetStepUp();
      expect(!(await ctx.ui.A.hasStepUpProof()), "control: the proof cookie could not be dropped");
      const s = await ctx.ui.A.signPending(ctx.state.safeId, nonce);
      expect(!s.error, `A could not sign #${nonce}: ${s.error}`);
      await waitNonce(ctx, ctx.state.safeAddress, nonce + 1);
      if (await ctx.ui.A.hasStepUpProof()) problems.push("signing a transaction with the passkey minted a step-up proof");
      expect(problems.length === 0, `${problems.join("; ")} (${seen.join(", ")})`);
      return seen.join(", ");
    },
  },
  {
    id: "mirror",
    title: "a Safe with an external owner mirrors proposals to the (mock) transaction service",
    async run(ctx) {
      if (!ctx.state.external) throw new Blocked("no external owner was added");
      const posts = ctx.mocks.tx.calls.filter((c) => c.startsWith("POST"));
      expect(posts.length > 0, `no proposal reached the transaction service (calls: ${ctx.mocks.tx.calls.slice(0, 5)})`);
      return `${posts.length} POST(s): ${[...new Set(posts)].slice(0, 3).join(", ")}`;
    },
  },
  {
    id: "alert-mails",
    title: "alert mails (SAFE_ALERT rows sent to the mail sink)",
    async run(ctx) {
      const hasType = ctx.sql(`SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'EmailType' AND e.enumlabel = 'SAFE_ALERT'`);
      if (hasType === "0") throw new Blocked("this schema has no SAFE_ALERT mail type");
      await sleep(3_000);
      const rows = ctx.sql(`SELECT "idempotencyKey", status FROM "Email" WHERE type = 'SAFE_ALERT' ORDER BY "createdAt"`);
      const list = rows ? rows.split("\n").map((l) => l.split("|")) : [];
      const events = new Set(list.map(([k]) => k.split(":")[1]));
      const notSent = list.filter(([, s]) => s !== "SENT");
      const want = ["safe_created", "proposed", "executed", "owners_changed", "key_registered", "key_replaced"];
      const missing = want.filter((e) => !events.has(e));
      expect(list.length > 0, "no SAFE_ALERT row at all");
      expect(missing.length === 0, `no alert for: ${missing.join(", ")} (seen: ${[...events].join(", ")})`);
      expect(notSent.length === 0, `${notSent.length} alert(s) not sent: ${notSent.slice(0, 3).map((r) => r.join("=")).join(", ")}`);
      expect(ctx.mocks.mail.mails.length >= list.length, `sink got ${ctx.mocks.mail.mails.length} mails for ${list.length} rows`);
      return `${list.length} alerts, events: ${[...events].join(", ")}; sink: ${ctx.mocks.mail.mails.length} mails`;
    },
  },
];

/** Withdraw every open proposal of the Safe through the database (test cleanup only). */
async function withdrawOpen(ctx) {
  ctx.sql(
    `DELETE FROM "FundSafeTransaction" WHERE "safeId" = ${q(ctx.state.safeId)} AND status IN ('PENDING','FAILED') AND nonce >= ${ctx.chain.read.nonce(ctx.state.safeAddress)}`,
  );
}

// Flows on the old code before an upgrade (mode `upgrade`), and the checks
// right after it.
export const PRE_UPGRADE = ["keys", "create", "fund"];

export const UPGRADE_FLOWS = [
  {
    id: "pre-upgrade-pending",
    title: "old code: A proposes a transfer that stays pending over the upgrade",
    async run(ctx) {
      needSafe(ctx);
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "0.5", token: "WXDAI" });
      ctx.state.carried = { nonce, to };
      return `#${nonce} pending`;
    },
  },
];

export const POST_UPGRADE = [
  {
    id: "upgrade-sessions",
    title: "sessions from the old code (no host) still work after the upgrade and get a host on use",
    async run(ctx) {
      const users = ["A", "B", "C"].map((w) => q(ctx.people[w].userId)).join(",");
      const nullRows = () => Number(ctx.sql(`SELECT count(*) FROM "Session" WHERE host IS NULL AND "userId" IN (${users})`));
      const before = nullRows();
      for (const who of ["A", "B", "C"]) await ctx.ui[who].accounts();
      const after = nullRows();
      expect(after < before, `still signed in, but no legacy session got a host on use (${before} rows without host before, ${after} after)`);
      return `A, B, C still signed in; sessions without host ${before} → ${after}`;
    },
  },
  {
    id: "upgrade-pending",
    title: "the proposal pending over the upgrade is signed by B and executes",
    async run(ctx) {
      if (!ctx.state.carried) throw new Blocked("nothing carried over");
      const { nonce, to } = ctx.state.carried;
      const rpIds = ctx.sql(`SELECT count(*) FROM "FundPasskeySigner" WHERE "rpId" IS NULL`);
      await signAndExpectExecuted(ctx, "B", nonce);
      expect(ctx.chain.read.tokenBalance(WXDAI, to) === parseEther("0.5"), "recipient did not get 0.5 WXDAI");
      return `#${nonce} executed; ${rpIds} signer row(s) without rpId`;
    },
  },
];

// The old code against the new schema: a short smoke test.
export const OLD_SMOKE = ["keys", "create", "fund", "transfer-token"];

export const OLD_SMOKE_FLOWS = [
  {
    id: "old-reads-alert-row",
    title: "old code lists e-mails and accounts while a SAFE_ALERT row exists",
    async run(ctx) {
      ctx.sql(`INSERT INTO "Email" (id, "fundId", type, "toEmail", "idempotencyKey", status, subject, "bodyText", "sentAt", "updatedAt")
               VALUES ('e2e-alert-row', ${q(ctx.fundId)}, 'SAFE_ALERT', ${q(ctx.people.A.email)}, 'SAFE_ALERT:e2e:smoke', 'SENT', 'Safe', 'e2e', now(), now())
               ON CONFLICT DO NOTHING`);
      const out = [];
      for (const path of ["/accounts", "/emails"]) {
        const r = await ctx.ui.A.visit(path);
        out.push(`${path}: ${r.status}${r.broken ? " error page" : ""}`);
      }
      expect(out.every((o) => /: [23]\d\d$/.test(o)), out.join(", "));
      return out.join(", ");
    },
  },
];
