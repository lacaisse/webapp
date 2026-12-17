import { readFileSync } from "node:fs";
// SPDX-License-Identifier: AGPL-3.0-or-later
// The flows. Each one returns or throws; the runner turns that into
// pass / fail / not-yet-possible (`blocked`), takes screenshots on a failure
// and fails any flow during which a CSP violation or page error happened.
// Chain facts are read with `cast` / plain RPC (ctx.chain), database facts
// with psql (ctx.sql), hashes are computed here with viem: never through the app.

import { encodeFunctionData, getAddress, parseAbi, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { dealErc20, erc20TransferData, rpc, safeTxHash } from "./lib/chain.mjs";
import { COW, EURE, filledAmount, preSignature, settleOnFork } from "./lib/cow.mjs";
import { matchesAnyLocale, msgRe } from "./lib/pages.mjs";
import { sleep, waitFor } from "./lib/proc.mjs";

export const WXDAI = "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d";
const BREAD = "0xa555d5344f6FB6c65da19e403Cb4c1eC4a1a5Ee3";
const REJECTION = /^\s*Rejection/;
const SENTINEL = "0x0000000000000000000000000000000000000001";

export class Blocked extends Error {}
export class Expectation extends Error {}

const expect = (cond, msg) => {
  if (!cond) throw new Expectation(msg);
};
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const lower = (xs) => xs.map((x) => x.toLowerCase());
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const newKey = () => {
  const key = generatePrivateKey();
  return { key, account: privateKeyToAccount(key), address: privateKeyToAccount(key).address };
};
const randomAddress = () => newKey().address;

const safeAbi = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  "function swapOwner(address prevOwner, address oldOwner, address newOwner)",
]);
const erc20 = parseAbi(["function deposit() payable", "function transfer(address,uint256) returns (bool)"]);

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

/** Send a transaction on the fork from an impersonated, funded account (not through the app). */
async function forkSend(ctx, from, to, data, value = 0n) {
  const url = ctx.chain.url;
  await rpc(url, "anvil_setBalance", [from, "0x" + parseEther("100").toString(16)]);
  await rpc(url, "anvil_impersonateAccount", [from]);
  const hash = await rpc(url, "eth_sendTransaction", [{ from, to, data, value: `0x${value.toString(16)}`, gas: "0x2DC6C0" }]);
  await rpc(url, "anvil_stopImpersonatingAccount", [from]);
  // A forked transaction reads untouched state from the fork URL: allow for a slow public RPC.
  const r = await waitFor(`receipt ${hash}`, () => rpc(url, "eth_getTransactionReceipt", [hash]), { timeoutMs: 120_000, everyMs: 200 });
  if (r.status !== "0x1") throw new Expectation(`fork transaction to ${to} reverted (${hash})`);
  return hash;
}

async function fundWxdai(ctx, to, amount) {
  const funder = randomAddress();
  await forkSend(ctx, funder, WXDAI, encodeFunctionData({ abi: erc20, functionName: "deposit" }), amount);
  await forkSend(ctx, funder, WXDAI, encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to, amount] }));
}

/** The raw fields of a Safe's row #nonce, and the hash computed here from them. */
function rowAt(ctx, safeId, safeAddress, nonce, status = null) {
  const row = ctx.sql(
    `SELECT id, "to", value, data, operation, "safeTxHash", status FROM "FundSafeTransaction" WHERE "safeId" = ${q(safeId)} AND nonce = ${nonce}${status ? ` AND status = ${q(status)}` : ""} ORDER BY "createdAt" DESC LIMIT 1`,
  );
  if (!row) return null;
  const [id, to, value, data, operation, hash, st] = row.split("|");
  const computed = safeTxHash({ chainId: 100, safe: safeAddress, to, value, data, operation: Number(operation), nonce });
  return { id, to, value, data, operation: Number(operation), hash: hash.toLowerCase(), computed: computed.toLowerCase(), status: st };
}

/**
 * The facts the signing dialog showed must be the transaction's: the hash
 * equals the one computed here from the raw fields, the full recipient and
 * the amount are shown. Old code (no dialog): nothing to check.
 */
function checkFacts(ctx, facts, { safeId, safeAddress, amount, recipient }) {
  if (!facts) return "no signing dialog (old code)";
  if (facts.legacy) return "old signing dialog (no facts to check)";
  expect(facts.state === "ready", `signing dialog not ready: ${facts.text.slice(0, 200)}`);
  const row = rowAt(ctx, safeId, safeAddress, facts.nonce);
  expect(row, `no row for #${facts.nonce}`);
  expect(row.hash === row.computed, `row #${facts.nonce} hash ${row.hash} ≠ hash of its fields ${row.computed}`);
  expect(facts.hash === row.computed, `dialog shows hash ${facts.hash}, the fields give ${row.computed}`);
  if (recipient) expect(facts.facts.toLowerCase().includes(recipient.toLowerCase()), `dialog does not show the full recipient ${recipient}: ${facts.facts.slice(0, 200)}`);
  // The signing host does not depend on token symbols (a pinned list is coming): the number only.
  const shownAmount = facts.onHost && amount ? amount.split(" ")[0] : amount;
  if (shownAmount) expect(facts.facts.includes(shownAmount), `${facts.onHost ? "signing page" : "dialog"} does not show the amount ${shownAmount}: ${facts.facts.slice(0, 200)}`);
  return `dialog #${facts.nonce} checked`;
}

const S = (ctx) => ({ safeId: ctx.state.safeId, safeAddress: ctx.state.safeAddress });

/** Propose with `proposer` (who signs in the dialog), check the dialog's facts, return the nonce. */
async function proposeTransfer(ctx, proposer, { to, amount, token, symbol, safe = S(ctx) }) {
  const before = Number(ctx.sql(`SELECT coalesce(max(nonce), -1) FROM "FundSafeTransaction" WHERE "safeId" = ${q(safe.safeId)}`));
  const res = await ctx.ui[proposer].proposeTransfer(safe.safeId, { to, amount, token });
  const nonce = Number(ctx.sql(`SELECT max(nonce) FROM "FundSafeTransaction" WHERE "safeId" = ${q(safe.safeId)}`));
  expect(nonce > before || res.sign, `no new proposal row after "${res.text}"`);
  checkFacts(ctx, res.sign, { ...safe, amount: `${amount} ${symbol ?? token}`, recipient: to });
  return { nonce: res.sign?.nonce ?? nonce, ...res };
}

async function signChecked(ctx, signer, nonce, expectFacts = {}, safe = S(ctx)) {
  const { match, ...facts } = expectFacts;
  const r = await ctx.ui[signer].signPending(safe.safeId, nonce, { match, verify: (f) => checkFacts(ctx, f, { ...safe, ...facts }) });
  if (r.error) throw new Expectation(`${signer} could not sign #${nonce}: ${r.error}`);
  return r;
}

async function signAndExpectExecuted(ctx, signer, nonce, expectFacts = {}, safe = S(ctx)) {
  await signChecked(ctx, signer, nonce, expectFacts, safe);
  await waitNonce(ctx, safe.safeAddress, nonce + 1);
}

function needSafe(ctx) {
  if (!ctx.state.safeId) throw new Blocked("no Safe (the create flow did not pass)");
}

function stepUp(ctx, who, action, asked) {
  ctx.state.stepUps.push({ who, action, asked, phase: ctx.phase });
}

const alertEvents = (ctx) => {
  const rows = ctx.sql(`SELECT "idempotencyKey", status FROM "Email" WHERE type::text = 'SAFE_ALERT' ORDER BY "createdAt"`);
  return rows ? rows.split("\n").map((l) => l.split("|")) : [];
};


/** FundSafe address-proof columns. */
function proofRow(ctx, safeId) {
  const [address, seal, owners, threshold] = ctx.sql(`SELECT address, coalesce("addressSeal", ''), array_to_string("setupOwners", ','), coalesce("setupThreshold"::text, '') FROM "FundSafe" WHERE id = ${q(safeId)}`).split("|");
  return { address, seal, setupOwners: owners ? owners.split(",") : [], setupThreshold: threshold ? Number(threshold) : null };
}

/** Is the error the server's address_mismatch refusal (looked up by message key)? */
const isAddressMismatch = (text) => msgRe("fund.safes.errors.address_mismatch").test(text ?? "");

/** Pending card of #nonce: shown, and which actions it offers (no actions = no card from pendingCard). */
async function cardActions(ctx, who, safeId, nonce) {
  const shown = (await ctx.ui[who].pendingNonces(safeId)).includes(nonce);
  const st = await ctx.ui[who].pendingCardState(safeId, nonce);
  return { shown, canSign: !!st?.canSign, canWithdraw: !!st?.canWithdraw, canReject: !!st?.canReject };
}

const logSize = (ctx) => (ctx.appLog ? readFileSync(ctx.appLog, "utf8").length : 0);
const logSince = (ctx, from) => (ctx.appLog ? readFileSync(ctx.appLog, "utf8").slice(from) : "");

/** Mails the sink received (`sinceMs`, 0 = the whole run) whose subject is the alert message at `key` (any locale) and names `safeName`. */
function mailsWithSubject(ctx, key, sinceMs, safeName) {
  return ctx.mocks.mail.mails.filter(
    (m) => m.at >= sinceMs && matchesAnyLocale(`fund.emails.safeAlert.event.${key}.subject`, m.subject) && (!safeName || m.subject.includes(safeName)),
  ).length;
}

export const FLOWS = [
  {
    id: "keys",
    title: "register 3 signing keys (A, B, C), step-up asked",
    async run(ctx) {
      const notes = [];
      for (const who of ["A", "B", "C"]) {
        const ui = ctx.ui[who];
        if (await ui.hasSigningKey()) {
          notes.push(`${who}: already registered`);
          continue;
        }
        await ui.forgetStepUp();
        const r = await ui.registerSigningKey();
        expect(r.deployed, `${who}: owner contract not deployed`);
        let titleNote = "";
        if (r.onHost) {
          expect(r.titleKind === "register", `${who}: the signing host's done state of a first registration is titled "${r.title}"`);
          titleNote = ", registered on the signing host";
        } else if (r.title && ctx.phase.startsWith("old")) {
          // The old code switches the title after a first registration (fixed since): noted only.
          titleNote = msgRe("fund.safes.passkey.replaceTitle").test(r.title) ? ", old code: title switches to the replace one" : "";
        } else if (r.title) {
          expect(!msgRe("fund.safes.passkey.replaceTitle").test(r.title), `${who}: the dialog of a first registration is titled "${r.title}"`);
          expect(msgRe("fund.safes.passkey.registerTitle").test(r.title), `${who}: unexpected dialog title "${r.title}" after a first registration`);
          titleNote = ", title kept";
        }
        notes.push(`${who}: ${r.address}${r.stepped ? " (step-up asked)" : ""}${titleNote}`);
        stepUp(ctx, who, "register and deploy key", r.stepped);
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
    title: "create a 2-of-3 Safe (form → review → create, step-up); owners and threshold on chain",
    async run(ctx) {
      const owners = ["A", "B", "C"].map((w) => ctx.people[w].email);
      await ctx.ui.A.forgetStepUp();
      const r = await ctx.ui.A.createSafe({ name: `E2E ${ctx.runTag}`, ownerEmails: owners, threshold: 2 });
      stepUp(ctx, "A", "create Safe", r.stepped);
      ctx.state.safeId = r.id;
      ctx.state.safeAddress = getAddress(r.address);
      const expected = owners.map((e) => activeSigner(ctx, e).address);
      if (r.review) {
        for (const a of expected) expect(r.review.toLowerCase().includes(a.toLowerCase()), `review step does not show ${a}`);
      }
      const chainOwners = ctx.chain.read.owners(r.address);
      expect(sameSet(chainOwners, expected), `owners on chain ${chainOwners} ≠ signer rows ${expected}`);
      expect(ctx.chain.read.threshold(r.address) === 2, `threshold on chain ${ctx.chain.read.threshold(r.address)}`);
      const dbAddr = ctx.sql(`SELECT address FROM "FundSafe" WHERE id = ${q(r.id)}`);
      expect(getAddress(dbAddr) === ctx.state.safeAddress, "page and database disagree on the address");
      return `${r.address}, 2 of 3${r.review ? ", review listed the 3 owner addresses" : ""}${r.stepped ? ", step-up asked" : ""}`;
    },
  },
  {
    id: "fund",
    title: "fund the Safe on the fork (10 WXDAI, 2 xDAI, 20 EURe)",
    async run(ctx) {
      needSafe(ctx);
      const safe = ctx.state.safeAddress;
      await fundWxdai(ctx, safe, parseEther("10"));
      await forkSend(ctx, randomAddress(), safe, "0x", parseEther("2"));
      await dealErc20(ctx.chain.url, EURE, safe, parseEther("20"));
      expect(ctx.chain.read.tokenBalance(WXDAI, safe) === parseEther("10"), "WXDAI not arrived");
      expect(ctx.chain.read.balance(safe) === parseEther("2"), "xDAI not arrived");
      expect(ctx.chain.read.tokenBalance(EURE, safe) === parseEther("20"), "EURe not arrived");
      return "10 WXDAI + 2 xDAI + 20 EURe";
    },
  },
  {
    id: "address-seal",
    title: "a Safe created in the app is sealed at activation: seal and setup stored, no notice, copy offered",
    async run(ctx) {
      needSafe(ctx);
      const row = proofRow(ctx, ctx.state.safeId);
      expect(row.seal, "FundSafe.addressSeal is empty after activation");
      const chainOwners = ctx.chain.read.owners(ctx.state.safeAddress);
      expect(sameSet(lower(row.setupOwners), lower(chainOwners)), `setupOwners ${row.setupOwners} ≠ owners on chain ${chainOwners}`);
      expect(row.setupThreshold === ctx.chain.read.threshold(ctx.state.safeAddress), `setupThreshold ${row.setupThreshold}`);
      const st = await ctx.ui.B.addressState(ctx.state.safeId);
      expect(!st.differs && !st.unproven, `notice shown on a sealed Safe: ${JSON.stringify(st)}`);
      expect(st.copy, "no copy button next to a sealed address");
      expect(st.depositCheck, "no deposit note on a sealed Safe");
      return `seal ${row.seal.slice(0, 10)}…, setup ${row.setupOwners.length} owners / ${row.setupThreshold}; no notice, copy and deposit note shown`;
    },
  },
  {
    id: "address-confirm",
    title: "a Safe without a seal: amber notice, no copy, still proposes and signs; a non-owner admin cannot confirm; an owner confirms (step-up, chain facts) and the seal is back",
    async run(ctx) {
      needSafe(ctx);
      const old = ctx.state.oldSafe;
      if (ctx.phase === "upgraded" && !old) throw new Blocked("no Safe from the old code (its flows did not pass)");
      const safe = old ?? S(ctx);
      const since = Date.now();
      if (!old) ctx.sql(`UPDATE "FundSafe" SET "addressSeal" = NULL WHERE id = ${q(safe.safeId)}`);
      expect(!proofRow(ctx, safe.safeId).seal, "the Safe still has a seal");
      const notes = [old ? "the old code's Safe" : "seal removed in the database"];
      // Amber, no copy, no deposit note.
      const st = await ctx.ui.B.addressState(safe.safeId);
      expect(st.unproven && !st.differs, `expected the amber notice only: ${JSON.stringify(st)}`);
      expect(!st.copy, "copy button offered for an unconfirmed address");
      expect(!st.depositCheck, "deposit note shown for an unconfirmed address");
      expect(st.confirmButton, "B (an owner of the Safe) gets no confirm button");
      // Still proposes and signs.
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "0.1", token: "WXDAI", safe });
      await signAndExpectExecuted(ctx, "B", nonce, { amount: "0.1 WXDAI", recipient: to }, safe);
      notes.push(`#${nonce} proposed, signed and executed while unconfirmed`);
      // D: an admin, neither an owner of this Safe nor a fund OWNER.
      expect(!lower(ctx.chain.read.owners(safe.safeAddress)).includes(activeSigner(ctx, ctx.people.D.email)?.address?.toLowerCase() ?? "-"), "D is an owner here");
      const d = await ctx.ui.D.addressState(safe.safeId);
      expect(d.unproven && !d.confirmButton, `D (admin, not an owner) ${d.confirmButton ? "gets a confirm button" : "sees no amber notice"}`);
      notes.push("D (admin, not an owner): no confirm button");
      // The "please confirm" mail: at least one (sent by sync).
      await ctx.ui.A.refreshSafe(safe.safeId);
      let asked = 0;
      // One mail per Safe, ever: for the old code's Safe it may have gone out at an earlier sync of this run.
      const safeName = ctx.sql(`SELECT name FROM "FundSafe" WHERE id = ${q(safe.safeId)}`);
      await waitFor("address mail", () => (asked = mailsWithSubject(ctx, "config_drift.address_unconfirmed", 0, safeName)) > 0, { timeoutMs: 30_000, everyMs: 1_000 }).catch(() => {});
      const got = ctx.mocks.mail.mails.filter((m) => m.at >= since).map((m) => m.subject);
      const rows = ctx.sql(`SELECT "idempotencyKey" FROM "Email" WHERE type::text = 'SAFE_ALERT' AND "idempotencyKey" LIKE 'SAFE_ALERT:config_drift:%'`);
      expect(asked > 0, `no 'please confirm the address' mail after a sync of an unconfirmed Safe (sink since: ${got.slice(0, 6).join(" / ") || "nothing"}; config_drift rows: ${rows ? rows.split("\n").length : 0})`);
      notes.push(`confirm mail(s): ${asked}`);
      // B confirms: step-up, the chain's facts.
      await ctx.ui.B.forgetStepUp();
      const c = await ctx.ui.B.confirmAddress(safe.safeId);
      stepUp(ctx, "B", "confirm a Safe's address", c.stepped);
      expect(!c.error, `confirmation refused: ${c.error}`);
      expect(c.stepped, "no step-up asked to confirm the address");
      expect(getAddress(c.address) === getAddress(safe.safeAddress), `dialog shows ${c.address}, the Safe is ${safe.safeAddress}`);
      const chainOwners = ctx.chain.read.owners(safe.safeAddress);
      const threshold = ctx.chain.read.threshold(safe.safeAddress);
      expect(sameSet(lower(c.owners), lower(chainOwners)), `dialog owners ${c.owners} ≠ chain ${chainOwners}`);
      const nums = (c.thresholdText ?? "").match(/\d+/g)?.map(Number) ?? [];
      expect(nums.includes(threshold) && nums.includes(chainOwners.length), `dialog threshold line "${c.thresholdText}" ≠ chain ${threshold} of ${chainOwners.length}`);
      await waitFor("seal written", () => !!proofRow(ctx, safe.safeId).seal, { timeoutMs: 15_000, everyMs: 500 }).catch(() => {});
      expect(proofRow(ctx, safe.safeId).seal, "no seal after the confirmation");
      const after = await ctx.ui.B.addressState(safe.safeId);
      expect(!after.unproven && !after.differs && after.copy, `after confirming: ${JSON.stringify(after)}`);
      notes.push(`confirmed by B (step-up asked; dialog: address, ${chainOwners.length} owners, ${threshold} of ${chainOwners.length}); sealed, notice gone, copy offered`);
      return notes.join("; ");
    },
  },
  {
    id: "address-differs",
    title: "stored address or seal changed: red notice, Propose / Sign / execute unavailable and refused by the server; restored: works again",
    async run(ctx) {
      needSafe(ctx);
      await withdrawOpen(ctx);
      const safe = S(ctx);
      const orig = proofRow(ctx, safe.safeId);
      expect(orig.seal, "the Safe has no seal to start from");
      const setAddress = (a) => ctx.sql(`UPDATE "FundSafe" SET address = ${q(a)} WHERE id = ${q(safe.safeId)}`);
      const setSeal = (v) => ctx.sql(`UPDATE "FundSafe" SET "addressSeal" = ${q(v)} WHERE id = ${q(safe.safeId)}`);
      const badSeal = `v1:${Buffer.alloc(32, 7).toString("base64")}`;
      const restore = () => {
        setAddress(orig.address);
        setSeal(orig.seal);
      };
      const notes = [];
      try {
        const n = ctx.chain.read.nonce(safe.safeAddress);
        // A pending transfer signed by A (1 of 2).
        const to1 = randomAddress();
        const { nonce } = await proposeTransfer(ctx, "A", { to: to1, amount: "0.1", token: "WXDAI" });
        expect(nonce === n, `the proposal took #${nonce}, the chain is at ${n}`);

        // 1. The stored address changes under a filled transfer form: the server refuses the proposal.
        const before = Number(ctx.sql(`SELECT count(*) FROM "FundSafeTransaction" WHERE "safeId" = ${q(safe.safeId)}`));
        let refused = null;
        let shown = false;
        const logFrom = logSize(ctx);
        try {
          await ctx.ui.A.proposeTransfer(safe.safeId, { to: randomAddress(), amount: "0.1", token: "WXDAI", beforeSubmit: async () => setAddress(randomAddress()) });
        } catch (e) {
          refused = e.message;
        }
        expect(Number(ctx.sql(`SELECT count(*) FROM "FundSafeTransaction" WHERE "safeId" = ${q(safe.safeId)}`)) === before, "a row was written");
        if (refused) {
          expect(isAddressMismatch(refused), `propose with a changed address refused with: ${refused}`);
          shown = true;
        } else {
          // The page re-renders red and unmounts the form: the refusal is only in the server's answer.
          const line = logSince(ctx, logFrom).split("\n").find((l) => /address_mismatch/.test(l));
          expect(line, "propose with a changed address: no row, but no refusal shown and none in the server log");
        }
        let st = await ctx.ui.B.addressState(safe.safeId);
        expect(st.differs && !st.unproven && !st.copy && !st.canPropose && !st.depositCheck, `page with a changed address: ${JSON.stringify(st)}`);
        let card = await cardActions(ctx, "B", safe.safeId, nonce);
        expect(card.shown && !card.canSign && !card.canWithdraw && !card.canReject, `#${nonce} with a changed address: ${JSON.stringify(card)}`);
        notes.push(`address changed: propose refused (address_mismatch${shown ? ", shown" : ", server log; the form closed without showing it"}), page red, no Propose / Sign / Withdraw / Reject`);
        restore();

        // 2. The seal changes under B's open signing dialog: the server refuses the signature.
        const signFrom = logSize(ctx);
        const s = await ctx.ui.B.signPendingAfter(safe.safeId, nonce, async () => setSeal(badSeal));
        let signShown = false;
        if (s.error) {
          expect(s.problem === "addressMismatch" || isAddressMismatch(s.error), `sign with a changed seal refused with: ${s.error}`);
          signShown = true;
        } else {
          const line = logSince(ctx, signFrom).split("\n").find((l) => /sign[^\n]*address_mismatch/.test(l));
          expect(line, "sign with a changed seal: the dialog closed, but no refusal in the server log");
        }
        const bSigs = Number(ctx.sql(`SELECT count(*) FROM "FundSafeSignature" g JOIN "FundSafeTransaction" t ON t.id = g."transactionId" WHERE t."safeId" = ${q(safe.safeId)} AND t.nonce = ${nonce} AND g."userId" = ${q(ctx.people.B.userId)}`));
        expect(bSigs === 0, "B's signature was stored");
        expect(ctx.chain.read.nonce(safe.safeAddress) === n, "something executed");
        st = await ctx.ui.B.addressState(safe.safeId);
        expect(st.differs && !st.canPropose && !st.copy, `page with a changed seal: ${JSON.stringify(st)}`);
        card = await cardActions(ctx, "A", safe.safeId, nonce);
        expect(card.shown && !card.canSign && !card.canWithdraw && !card.canReject, `#${nonce} with a changed seal: ${JSON.stringify(card)}`);
        notes.push(`seal changed: signature refused (address_mismatch${signShown ? ", shown" : ", server log; the dialog closed without showing it"}), nothing stored or executed, page red`);
        restore();

        // 3. Execution: #n+1 gets both signatures but waits for its nonce; the
        //    Safe's nonce is then moved on the fork (as if #n ran elsewhere).
        const to2 = randomAddress();
        const p2 = await proposeTransfer(ctx, "A", { to: to2, amount: "0.2", token: "WXDAI" });
        expect(p2.nonce === n + 1, `second proposal took #${p2.nonce}`);
        await signChecked(ctx, "B", p2.nonce, { amount: "0.2 WXDAI", recipient: to2 });
        expect(ctx.chain.read.nonce(safe.safeAddress) === n, "executed out of order");
        // Opening the page syncs (and may execute), so the seal changes before the nonce makes #n+1 executable.
        await ctx.ui.B.openSafe(safe.safeId, "signers");
        setSeal(badSeal);
        await rpc(ctx.chain.url, "anvil_setStorageAt", [safe.safeAddress, "0x5", `0x${(n + 1).toString(16).padStart(64, "0")}`]);
        expect(ctx.chain.read.nonce(safe.safeAddress) === n + 1, "could not move the nonce on the fork");
        const r = await ctx.ui.B.clickRefreshHere();
        await sleep(5_000);
        expect(ctx.chain.read.nonce(safe.safeAddress) === n + 1, `#${n + 1} executed with a changed seal`);
        await sleep(31_000); // past the page sync's 30 s debounce (services/safe/sync.ts)
        await ctx.ui.B.openSafe(safe.safeId, "signers");
        await sleep(5_000);
        expect(ctx.chain.read.nonce(safe.safeAddress) === n + 1, `#${n + 1} executed by the page sync with a changed seal`);
        expect(ctx.chain.read.tokenBalance(WXDAI, to2) === 0n, "recipient paid with a changed seal");
        notes.push(`fully signed #${n + 1} not executed by Refresh or the page sync with a changed seal${r.mismatchShown ? " (refusal shown)" : ""}`);

        // 4. Restored: the page is clean and the waiting transaction executes.
        restore();
        st = await ctx.ui.B.addressState(safe.safeId);
        expect(!st.differs && !st.unproven && st.copy && st.canPropose, `after restoring: ${JSON.stringify(st)}`);
        await ctx.ui.B.refreshSafe(safe.safeId);
        await waitNonce(ctx, safe.safeAddress, n + 2);
        expect(ctx.chain.read.tokenBalance(WXDAI, to2) === parseEther("0.2"), "recipient not paid after restoring");
        notes.push(`restored: page clean, #${n + 1} executed`);
      } finally {
        restore();
      }
      return notes.join("; ");
    },
  },
  {
    id: "withdraw-rule",
    title: "withdraw: another owner while only the proposer signed (step-up), not once someone else signed; the proposer always",
    async run(ctx) {
      needSafe(ctx);
      await withdrawOpen(ctx);
      const safe = S(ctx);
      const rowGone = (nonce) => !ctx.sql(`SELECT id FROM "FundSafeTransaction" WHERE "safeId" = ${q(safe.safeId)} AND nonce = ${nonce} AND status = 'PENDING'`);
      const notes = [];
      // 1. A proposes and signs; B (an owner, not the proposer) may withdraw, with step-up.
      const { nonce: a } = await proposeTransfer(ctx, "A", { to: randomAddress(), amount: "0.1", token: "WXDAI" });
      const dCard = await cardActions(ctx, "D", safe.safeId, a);
      const dOwner = lower(ctx.chain.read.owners(safe.safeAddress)).includes(activeSigner(ctx, ctx.people.D.email)?.address?.toLowerCase() ?? "-");
      if (!dOwner) {
        expect(!dCard.canWithdraw, `D (admin, not an owner) is offered Withdraw on #${a}`);
        notes.push("D (not an owner): no Withdraw");
      }
      let card = await cardActions(ctx, "B", safe.safeId, a);
      expect(card.canWithdraw, `B gets no Withdraw on #${a} signed only by its proposer`);
      await ctx.ui.B.forgetStepUp();
      const w1 = await ctx.ui.B.withdrawPending(safe.safeId, a);
      stepUp(ctx, "B", "withdraw someone else's proposal", w1.stepped);
      expect(w1.withdrawn, `B's withdrawal refused: ${w1.refused}`);
      expect(w1.stepped, "no step-up asked to withdraw someone else's proposal");
      expect(rowGone(a), `#${a} still pending`);
      notes.push(`#${a}: B withdrew it (step-up asked)`);
      // 2. A proposes without signing, C signs: B no longer may; A still may.
      const p = await ctx.ui.A.proposeTransfer(safe.safeId, { to: randomAddress(), amount: "0.1", token: "WXDAI", sign: false });
      const b = p.sign?.nonce ?? Number(ctx.sql(`SELECT max(nonce) FROM "FundSafeTransaction" WHERE "safeId" = ${q(safe.safeId)} AND status = 'PENDING'`));
      await signChecked(ctx, "C", b);
      expect(!rowGone(b) && ctx.chain.read.nonce(safe.safeAddress) <= b, `#${b} executed with one signature`);
      card = await cardActions(ctx, "B", safe.safeId, b);
      expect(!card.canWithdraw, `B is offered Withdraw on #${b} after C signed it`);
      expect(card.canReject, `B can neither withdraw nor reject #${b}`);
      card = await cardActions(ctx, "A", safe.safeId, b);
      expect(card.canWithdraw, `the proposer A gets no Withdraw on #${b}`);
      await ctx.ui.A.forgetStepUp();
      const w2 = await ctx.ui.A.withdrawPending(safe.safeId, b);
      stepUp(ctx, "A", "withdraw own proposal", w2.stepped);
      expect(w2.withdrawn, `A's withdrawal refused: ${w2.refused}`);
      expect(!w2.stepped, "step-up asked of the proposer");
      expect(rowGone(b), `#${b} still pending`);
      notes.push(`#${b} (signed by C): B no Withdraw, Reject offered; A (proposer) withdrew it without step-up`);
      return notes.join("; ");
    },
  },
  {
    id: "transfer-token",
    title: "token transfer: A proposes and signs, B signs (dialog facts and hash checked), executed",
    async run(ctx) {
      needSafe(ctx);
      const to = randomAddress();
      const { nonce, sign } = await proposeTransfer(ctx, "A", { to, amount: "1.5", token: "WXDAI" });
      await signAndExpectExecuted(ctx, "B", nonce, { amount: "1.5 WXDAI", recipient: to });
      const got = ctx.chain.read.tokenBalance(WXDAI, to);
      expect(got === parseEther("1.5"), `recipient holds ${got}`);
      const checked = sign && !sign.legacy ? `${sign.onHost ? "both signing pages (/t/<id>)" : "both dialogs"} showed amount, recipient and the computed hash` : "old signing dialog: no facts to check";
      return `#${nonce} executed, recipient holds 1.5 WXDAI; ${checked}`;
    },
  },
  {
    id: "transfer-native",
    title: "native transfer: A proposes and signs, C signs, executed",
    async run(ctx) {
      needSafe(ctx);
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "0.25", token: "native", symbol: "xDAI" });
      await signAndExpectExecuted(ctx, "C", nonce, { amount: "0.25 xDAI", recipient: to });
      const got = ctx.chain.read.balance(to);
      expect(got === parseEther("0.25"), `recipient holds ${got} wei`);
      return `#${nonce} executed, recipient holds 0.25 xDAI`;
    },
  },
  {
    id: "reject",
    title: "reject end to end: B proposes the rejection of A's transfer, A signs it, the nonce is used, nothing sent",
    async run(ctx) {
      needSafe(ctx);
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "0.5", token: "WXDAI" });
      const r = await ctx.ui.B.rejectPending(ctx.state.safeId, nonce);
      checkFacts(ctx, r.sign, S(ctx));
      const rej = rowAt(ctx, ctx.state.safeId, ctx.state.safeAddress, nonce, "PENDING");
      expect(rej && rej.to.toLowerCase() === ctx.state.safeAddress.toLowerCase() && rej.data === "0x", `no pending rejection row at #${nonce}`);
      await signAndExpectExecuted(ctx, "A", nonce, { match: REJECTION });
      expect(ctx.chain.read.tokenBalance(WXDAI, to) === 0n, "the rejected transfer was paid out");
      const left = await ctx.ui.A.pendingNonces(ctx.state.safeId);
      expect(!left.includes(nonce), `#${nonce} still listed as pending`);
      const statuses = ctx.sql(`SELECT string_agg(kind || ':' || status, ',') FROM "FundSafeTransaction" WHERE "safeId" = ${q(ctx.state.safeId)} AND nonce = ${nonce}`);
      return `#${nonce} rejected on chain; rows: ${statuses}`;
    },
  },
  {
    id: "tampered-row",
    title: "rewritten row (calldata swapped, hash recomputed, old summary): blocked, nothing executes; Reject and Withdraw free the queue",
    async run(ctx) {
      needSafe(ctx);
      const safe = ctx.state.safeAddress;
      const tamper = async (nonce, other) => {
        const row = rowAt(ctx, ctx.state.safeId, safe, nonce, "PENDING");
        expect(row, `no pending row #${nonce}`);
        const data = erc20TransferData(other, parseEther("1"));
        const hash = safeTxHash({ chainId: 100, safe, to: WXDAI, value: row.value, data, operation: row.operation, nonce });
        ctx.sql(`DELETE FROM "FundSafeSignature" WHERE "transactionId" = ${q(row.id)}`);
        ctx.sql(`UPDATE "FundSafeTransaction" SET data = ${q(data)}, "safeTxHash" = ${q(hash)} WHERE id = ${q(row.id)}`);
        return row.id;
      };
      const checkBlocked = async (nonce) => {
        const out = [];
        for (const who of ["B", "A"]) {
          const card = await ctx.ui[who].pendingCardState(ctx.state.safeId, nonce);
          expect(card, `${who}: no pending card #${nonce}`);
          expect(card.mismatch, `${who}: card #${nonce} not marked as mismatching: ${card.text.slice(0, 160)}`);
          if (card.canSign) {
            const s = await ctx.ui[who].signPending(ctx.state.safeId, nonce);
            expect(s.error && s.blocked, `${who}: the signing dialog was not blocked on #${nonce}: ${s.error ?? "signed"}`);
          }
          out.push(`${who}: blocked${card.canSign ? " (dialog)" : " (no Sign)"}`);
        }
        return out.join(", ");
      };
      // 1. Rewritten, then rejected.
      const other1 = randomAddress();
      const { nonce: n1 } = await proposeTransfer(ctx, "A", { to: randomAddress(), amount: "1", token: "WXDAI" });
      await tamper(n1, other1);
      const blocked1 = await checkBlocked(n1);
      const rj = await ctx.ui.B.rejectPending(ctx.state.safeId, n1);
      checkFacts(ctx, rj.sign, S(ctx));
      await signAndExpectExecuted(ctx, "A", n1, { match: REJECTION });
      expect(ctx.chain.read.tokenBalance(WXDAI, other1) === 0n, "the rewritten transfer executed");
      // 2. Rewritten, then withdrawn.
      const other2 = randomAddress();
      const { nonce: n2 } = await proposeTransfer(ctx, "A", { to: randomAddress(), amount: "1", token: "WXDAI" });
      expect(n2 === n1 + 1, `next proposal took #${n2}, expected #${n1 + 1}`);
      await tamper(n2, other2);
      const blocked2 = await checkBlocked(n2);
      const w = await ctx.ui.A.withdrawPending(ctx.state.safeId, n2);
      expect(w.withdrawn, `withdraw refused: ${w.refused}`);
      const left = await ctx.ui.A.pendingNonces(ctx.state.safeId);
      expect(!left.includes(n2), `#${n2} still pending after the withdrawal`);
      // The queue is free: a new transfer takes #n2 and executes.
      const to3 = randomAddress();
      const { nonce: n3 } = await proposeTransfer(ctx, "A", { to: to3, amount: "0.1", token: "WXDAI" });
      expect(n3 === n2, `after the withdrawal the next proposal took #${n3}, expected #${n2}`);
      await signAndExpectExecuted(ctx, "B", n3, { amount: "0.1 WXDAI", recipient: to3 });
      expect(ctx.chain.read.tokenBalance(WXDAI, other2) === 0n, "the second rewritten transfer executed");
      return `#${n1} ${blocked1}, rejected; #${n2} ${blocked2}, withdrawn; #${n3} executed after`;
    },
  },
  {
    id: "step-up",
    title: "step-up: key, Safe creation, role change, admin invite ask; a Safe signature leaves no proof cookie",
    async run(ctx) {
      needSafe(ctx);
      const problems = [];
      const mine = ctx.state.stepUps.filter((s) => s.phase === ctx.phase);
      for (const action of ["register and deploy key", "create Safe"]) {
        const hits = mine.filter((s) => s.action === action);
        if (hits.length && hits.some((s) => !s.asked)) problems.push(`${action} did not ask`);
      }
      // Role change (E: VIEWER → OPERATOR).
      await ctx.ui.A.forgetStepUp();
      const rc = await ctx.ui.A.changeRole(ctx.people.E.email, "Operator");
      stepUp(ctx, "A", "change a role", rc.stepped);
      const role = ctx.sql(`SELECT role FROM "FundMember" WHERE "userId" = ${q(ctx.people.E.userId)} AND "fundId" = ${q(ctx.fundId)}`);
      if (!rc.stepped) problems.push("a role change did not ask");
      if (role !== "OPERATOR") problems.push(`role change not applied (${role}${rc.error ? `: ${rc.error}` : ""})`);
      // Invite of an admin.
      await ctx.ui.A.forgetStepUp();
      const invitee = `e2e.invite.${Date.now()}@example.org`;
      const inv = await ctx.ui.A.invite(invitee, "Admin");
      stepUp(ctx, "A", "invite an admin", inv.stepped);
      if (!inv.stepped) problems.push("inviting an admin did not ask");
      const invited = Number(ctx.sql(`SELECT count(*) FROM "FundInvite" WHERE email = ${q(invitee)}`));
      if (invited !== 1) problems.push(`invite not stored (${inv.error ?? "no row"})`);
      // A Safe signature mints no proof.
      const { nonce } = await proposeTransfer(ctx, "B", { to: randomAddress(), amount: "0.1", token: "WXDAI" });
      await ctx.ui.A.forgetStepUp();
      expect(!(await ctx.ui.A.hasStepUpProof()), "control: the proof cookie could not be dropped");
      await signAndExpectExecuted(ctx, "A", nonce);
      if (await ctx.ui.A.hasStepUpProof()) problems.push("signing a transaction with the passkey left a step-up proof cookie");
      const seen = ctx.state.stepUps.filter((s) => s.phase === ctx.phase).map((s) => `${s.who} ${s.action}: ${s.asked ? "asked" : "NOT asked"}`);
      expect(problems.length === 0, `${problems.join("; ")} (${seen.join(", ")})`);
      return `${seen.join(", ")}; no proof cookie after a Safe signature`;
    },
  },
  {
    id: "owner-add-external",
    title: "owner add (external address, typed holder, acknowledgement), signed by B, on chain",
    async run(ctx) {
      needSafe(ctx);
      const external = randomAddress();
      ctx.state.external = external;
      const nonce = ctx.chain.read.nonce(ctx.state.safeAddress);
      await ctx.ui.A.forgetStepUp();
      const r = await ctx.ui.A.proposeAddOwner(ctx.state.safeId, { external: { address: external, label: "E2E external", holder: { name: "E2E Holder" } } });
      stepUp(ctx, "A", "owner change", r.stepped);
      checkFacts(ctx, r.sign, S(ctx));
      expect(!r.sign || r.sign.facts.toLowerCase().includes(external.toLowerCase()), "the dialog does not show the new owner");
      await signAndExpectExecuted(ctx, "B", nonce);
      const owners = ctx.chain.read.owners(ctx.state.safeAddress);
      expect(owners.includes(external), `external ${external} not an owner: ${owners}`);
      const holder = ctx.sql(`SELECT coalesce("holderName", '') FROM "FundSafeOwner" WHERE "safeId" = ${q(ctx.state.safeId)} AND address = ${q(external)} AND "removedAt" IS NULL`);
      expect(holder === "E2E Holder", `holder not stored (${holder})`);
      return `owners now ${owners.length}, threshold ${ctx.chain.read.threshold(ctx.state.safeAddress)}, holder stored${r.stepped ? ", step-up asked" : ", no step-up (passkey proposer)"}`;
    },
  },
  {
    id: "mirror",
    title: "a Safe with an external owner mirrors proposals and signatures to the (mock) transaction service",
    async run(ctx) {
      if (!ctx.state.external) throw new Blocked("no external owner was added");
      const { nonce } = await proposeTransfer(ctx, "A", { to: randomAddress(), amount: "0.1", token: "WXDAI" });
      const row = rowAt(ctx, ctx.state.safeId, ctx.state.safeAddress, nonce, "PENDING");
      await sleep(2_000);
      const mirrored = ctx.mocks.tx.txs.get(row.hash);
      expect(mirrored, `#${nonce} (${row.hash}) did not reach the transaction service`);
      expect(mirrored.confirmations.length >= 1, "the proposer's signature is not on the transaction service");
      await signAndExpectExecuted(ctx, "B", nonce);
      await sleep(1_000);
      expect(mirrored.confirmations.length >= 2 || ctx.chain.read.nonce(ctx.state.safeAddress) > nonce, "B's signature did not reach the transaction service");
      return `#${nonce} mirrored with ${mirrored.confirmations.length} confirmation(s)`;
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
      const foreign = WXDAI; // has code, is not D's signer proxy
      ctx.sql(`UPDATE "FundPasskeySigner" SET address = ${q(foreign)} WHERE "fundId" = ${q(ctx.fundId)} AND address = ${q(row.address)}`);
      const nonce = ctx.chain.read.nonce(ctx.state.safeAddress);
      let refused = null;
      try {
        await ctx.ui.A.proposeAddOwner(ctx.state.safeId, { memberLabel: ctx.people.D.name });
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
      await withdrawOpen(ctx);
      expect(refused, "the app accepted the foreign signer address");
      return `refused: ${refused.slice(0, 160)}`;
    },
  },
  {
    id: "owner-add-member",
    title: "owner add (team member D), signed by B, on chain",
    async run(ctx) {
      needSafe(ctx);
      if (!activeSigner(ctx, ctx.people.D.email)) await ctx.ui.D.registerSigningKey();
      const dAddr = activeSigner(ctx, ctx.people.D.email).address;
      const nonce = ctx.chain.read.nonce(ctx.state.safeAddress);
      const r = await ctx.ui.A.proposeAddOwner(ctx.state.safeId, { memberLabel: ctx.people.D.name });
      checkFacts(ctx, r.sign, S(ctx));
      await signAndExpectExecuted(ctx, "B", nonce);
      const owners = ctx.chain.read.owners(ctx.state.safeAddress);
      expect(owners.includes(dAddr), `D's signer ${dAddr} not an owner: ${owners}`);
      return `D (${dAddr}) is an owner; ${owners.length} owners`;
    },
  },
  {
    id: "replace-key",
    title: "replace C's key; the old key (still the Safe's owner) keeps signing until the swap",
    async run(ctx) {
      needSafe(ctx);
      const safe = ctx.state.safeAddress;
      const old = activeSigner(ctx, ctx.people.C.email).address;
      const to = randomAddress();
      const { nonce } = await proposeTransfer(ctx, "A", { to, amount: "0.1", token: "WXDAI" });
      const r = await ctx.ui.C.registerSigningKey({ replace: true });
      const fresh = activeSigner(ctx, ctx.people.C.email).address;
      ctx.state.replaced = { old, fresh };
      expect(fresh !== old, "no new signer row after the replacement");
      expect(ctx.chain.read.owners(safe).includes(old), "old key left the Safe at replacement");
      const s = await ctx.ui.C.signPending(ctx.state.safeId, nonce, { verify: (f) => checkFacts(ctx, f, { ...S(ctx), amount: "0.1 WXDAI", recipient: to }) });
      if (s.error) {
        await signAndExpectExecuted(ctx, "B", nonce).catch(() => {});
        throw new Expectation(`after the replacement C cannot sign #${nonce} with the old key: ${s.error}`);
      }
      await waitNonce(ctx, safe, nonce + 1);
      const used = ctx.sql(`SELECT p.address FROM "FundSafeSignature" g JOIN "FundSafeTransaction" t ON t.id = g."transactionId" JOIN "FundPasskeySigner" p ON p.id = g."passkeyId" WHERE t."safeId" = ${q(ctx.state.safeId)} AND t.nonce = ${nonce} AND g."userId" = ${q(ctx.people.C.userId)}`);
      expect(!used || getAddress(used) === old, `C's signature on #${nonce} came from ${used}, not the old key ${old}`);
      return `old ${old} signed #${nonce} after the replacement by ${fresh}${r.quorumAck ? "; quorum acknowledgement asked" : ""}${r.stepped ? "; step-up asked" : ""}`;
    },
  },
  {
    id: "owner-swap",
    title: "owner swap of C's replaced key for the new one, from the banner, on chain",
    async run(ctx) {
      needSafe(ctx);
      if (!ctx.state.replaced) throw new Blocked("no replaced key (the replace-key flow did not get that far)");
      const { old, fresh } = ctx.state.replaced;
      const safe = ctx.state.safeAddress;
      const swapNonce = ctx.chain.read.nonce(safe);
      let proposer = "C";
      let r;
      try {
        r = await ctx.ui.C.proposeSwapFromBanner(ctx.state.safeId, ctx.people.C.name);
      } catch {
        proposer = "A";
        r = await ctx.ui.A.proposeSwapFromBanner(ctx.state.safeId, ctx.people.C.name);
      }
      checkFacts(ctx, r.sign, S(ctx));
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
    title: "conversion EURe → BREAD: floor refusal, quote, start, sign, pre-signature on the fork, second refused, fill",
    async run(ctx) {
      needSafe(ctx);
      const cow = ctx.mocks.cow.state;
      const safe = ctx.state.safeAddress;
      // Below the 95 % floor: refused.
      cow.priceFactor = 0.94;
      const low = await ctx.ui.A.convert(ctx.state.safeId, { pair: "EURe → BREAD", amount: "5" });
      if (!low.offered) throw new Expectation("no Convert button (pair EURe → BREAD not offered)");
      expect(low.belowFloor || !low.proposeEnabled, `a quote at 94 % of the market could be proposed: ${low.text.slice(0, 200)}`);
      // At the market: start, sign.
      cow.priceFactor = 1;
      const nonce = ctx.chain.read.nonce(safe);
      const ok = await ctx.ui.A.convert(ctx.state.safeId, { pair: "EURe → BREAD", amount: "5", propose: true });
      expect(ok.quoted, `no quote at the market price: ${ok.error ?? ok.text.slice(0, 200)}`);
      expect(!ok.proposeError, `start refused: ${ok.proposeError}`);
      const orders = [...ctx.mocks.cow.state.orders.values()];
      expect(orders.length === 1, `${orders.length} order(s) posted to the CoW fake`);
      const order = orders[0];
      checkFacts(ctx, ok.proposal?.sign, S(ctx));
      expect(!ok.proposal?.sign || ok.proposal.sign.facts.toLowerCase().includes(order.uid.toLowerCase()), "the dialog does not show the order uid");
      await signAndExpectExecuted(ctx, "B", nonce);
      const pre = await preSignature(ctx.chain.url, order.uid);
      expect(pre > 0n, `preSignature(${order.uid}) is 0 on the fork after execution`);
      // A second conversion while this one is open: refused.
      const second = await ctx.ui.A.convert(ctx.state.safeId, { pair: "EURe → BREAD", amount: "1", propose: true });
      expect(!second.proposal, "a second conversion was started while one is open");
      const conv = () => ctx.sql(`SELECT status FROM "FundConversion" WHERE "safeId" = ${q(ctx.state.safeId)} ORDER BY "createdAt" DESC LIMIT 1`);
      expect(Number(ctx.sql(`SELECT count(*) FROM "FundConversion" WHERE "safeId" = ${q(ctx.state.safeId)}`)) === 1, "a second conversion row exists");
      // Fill on the fork as a solver would, then the page picks it up.
      const wxdaiBefore = ctx.chain.read.tokenBalance(WXDAI, safe);
      let fill = "not settled";
      try {
        await settleOnFork(ctx.chain.url, order, {
          solver: randomAddress(),
          fundBuy: (amount) => fundWxdai(ctx, COW.settlement, amount),
        });
        const filled = await filledAmount(ctx.chain.url, order.uid);
        expect(filled === BigInt(order.sellAmount), `filledAmount ${filled}`);
        expect(ctx.chain.read.tokenBalance(WXDAI, safe) - wxdaiBefore === BigInt(order.buyAmount), "the Safe did not get the buy amount");
        await waitFor(
          "the conversion to leave FILLING",
          async () => {
            await ctx.ui.A.openSafe(ctx.state.safeId);
            return conv() !== "FILLING" && conv();
          },
          { timeoutMs: 60_000, everyMs: 3_000 },
        );
        fill = `filled on the fork, conversion ${conv()}`;
        // Second step: unwrap + mint BREAD, proposed from the conversions card.
        const breadBefore = ctx.chain.read.tokenBalance(BREAD, safe);
        const n2 = ctx.chain.read.nonce(safe);
        const step = await ctx.ui.A.conversionNextStep(ctx.state.safeId);
        checkFacts(ctx, step.sign, S(ctx));
        await signAndExpectExecuted(ctx, "B", n2);
        const minted = ctx.chain.read.tokenBalance(BREAD, safe) - breadBefore;
        expect(minted > 0n, "no BREAD minted by the second step");
        await waitFor("the conversion to be done", async () => (await ctx.ui.A.openSafe(ctx.state.safeId), conv() === "DONE"), { timeoutMs: 60_000, everyMs: 3_000 });
        fill += `, mint step #${n2} executed (+${minted} BREAD units), conversion DONE`;
      } catch (e) {
        fill = `settlement on the fork not done: ${String(e.message).slice(0, 160)}`;
        throw new Expectation(`${fill}`);
      }
      return `floor refusal ok (94 %); order ${order.uid.slice(0, 18)}… pre-signed on chain; second conversion refused${second.proposeError ? ` (${second.proposeError.slice(0, 80)})` : ""}; ${fill}`;
    },
  },
  {
    id: "real-setup",
    title: "2-of-3 with 1 passkey + 2 wallets: passkey + wallet (via tx service) execute; wallets alone transfer and swap the passkey out; app syncs",
    async run(ctx) {
      const w1 = newKey();
      const w2 = newKey();
      const w3 = newKey();
      await ctx.ui.A.forgetStepUp();
      const r = await ctx.ui.A.createSafe({
        name: `E2E wallets ${ctx.runTag}`,
        ownerEmails: [ctx.people.A.email],
        externals: [
          { address: w1.address, label: "Wallet one", holder: { name: "Holder One" } },
          { address: w2.address, label: "Wallet two", holder: { name: "Holder Two" } },
        ],
        threshold: 2,
      });
      const safe = { safeId: r.id, safeAddress: getAddress(r.address) };
      const aSigner = activeSigner(ctx, ctx.people.A.email).address;
      expect(sameSet(ctx.chain.read.owners(r.address), [aSigner, w1.address, w2.address]), `owners on chain ${ctx.chain.read.owners(r.address)}`);
      await fundWxdai(ctx, safe.safeAddress, parseEther("3"));
      // Passkey + one wallet signature delivered through the transaction service.
      const to1 = randomAddress();
      const { nonce: n1 } = await proposeTransfer(ctx, "A", { to: to1, amount: "1", token: "WXDAI", safe });
      const row = rowAt(ctx, safe.safeId, safe.safeAddress, n1, "PENDING");
      expect(ctx.mocks.tx.txs.get(row.hash), "the proposal was not mirrored to the transaction service");
      const typed = (t) => ({
        domain: { chainId: 100, verifyingContract: safe.safeAddress },
        types: {
          SafeTx: [
            { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" },
            { name: "operation", type: "uint8" }, { name: "safeTxGas", type: "uint256" }, { name: "baseGas", type: "uint256" },
            { name: "gasPrice", type: "uint256" }, { name: "gasToken", type: "address" }, { name: "refundReceiver", type: "address" },
            { name: "nonce", type: "uint256" },
          ],
        },
        primaryType: "SafeTx",
        message: {
          to: t.to, value: BigInt(t.value), data: t.data, operation: t.operation, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n,
          gasToken: "0x0000000000000000000000000000000000000000", refundReceiver: "0x0000000000000000000000000000000000000000", nonce: BigInt(t.nonce),
        },
      });
      const sig1 = await w1.account.signTypedData(typed({ ...row, nonce: n1 }));
      ctx.mocks.tx.addConfirmation(row.hash, w1.address, sig1);
      await ctx.ui.A.refreshSafe(safe.safeId);
      await waitNonce(ctx, safe.safeAddress, n1 + 1).catch(async () => {
        await ctx.ui.A.refreshSafe(safe.safeId);
        await waitNonce(ctx, safe.safeAddress, n1 + 1);
      });
      expect(ctx.chain.read.tokenBalance(WXDAI, to1) === parseEther("1"), "passkey + wallet transfer not paid out");
      // The wallets alone, straight on chain.
      const execByWallets = async (tx) => {
        const nonce = ctx.chain.read.nonce(safe.safeAddress);
        const t = { ...tx, operation: 0, nonce };
        const sigs = await Promise.all([w1, w2].map(async (w) => ({ owner: w.address.toLowerCase(), sig: await w.account.signTypedData(typed(t)) })));
        sigs.sort((a, b) => (a.owner < b.owner ? -1 : 1));
        const signatures = `0x${sigs.map((s) => s.sig.slice(2)).join("")}`;
        const data = encodeFunctionData({
          abi: safeAbi,
          functionName: "execTransaction",
          args: [t.to, BigInt(t.value), t.data, 0, 0n, 0n, 0n, "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000", signatures],
        });
        await forkSend(ctx, randomAddress(), safe.safeAddress, data);
        await waitNonce(ctx, safe.safeAddress, nonce + 1);
      };
      const to2 = randomAddress();
      await execByWallets({ to: WXDAI, value: "0", data: erc20TransferData(to2, parseEther("0.5")) });
      expect(ctx.chain.read.tokenBalance(WXDAI, to2) === parseEther("0.5"), "wallet-only transfer not paid out");
      const owners = ctx.chain.read.owners(safe.safeAddress);
      const i = owners.indexOf(aSigner);
      const prev = i === 0 ? SENTINEL : owners[i - 1];
      await execByWallets({
        to: safe.safeAddress,
        value: "0",
        data: encodeFunctionData({ abi: safeAbi, functionName: "swapOwner", args: [prev, aSigner, w3.address] }),
      });
      const chainOwners = ctx.chain.read.owners(safe.safeAddress);
      expect(sameSet(chainOwners, [w1.address, w2.address, w3.address]), `after the swap owners on chain ${chainOwners}`);
      // The app catches up.
      const alertsBefore = alertEvents(ctx).filter(([k]) => k.includes("owners_changed")).length;
      await ctx.ui.A.refreshSafe(safe.safeId);
      const shown = await ctx.ui.A.ownerAddresses(safe.safeId);
      const expected = lower(chainOwners);
      expect(expected.every((a) => shown.includes(a)) && !shown.includes(aSigner.toLowerCase()), `Signers tab shows ${shown}, chain has ${expected}`);
      const active = ctx.sql(`SELECT string_agg(lower(address), ',') FROM "FundSafeOwner" WHERE "safeId" = ${q(safe.safeId)} AND "removedAt" IS NULL`).split(",");
      expect(sameSet(active.sort(), [...expected].sort()), `database owners ${active} ≠ chain ${expected}`);
      await sleep(2_000);
      const alertsAfter = alertEvents(ctx).filter(([k]) => k.includes("owners_changed")).length;
      expect(alertsAfter > alertsBefore, "no owners_changed alert after the sync");
      return `#${n1} passkey + wallet via tx service executed; wallets alone: transfer and swap of the passkey out; app shows ${expected.length} owners, owners_changed sent`;
    },
  },
  {
    id: "alert-mails",
    title: "alert mails for every event, sent to the mail sink",
    async run(ctx) {
      const hasType = ctx.sql(`SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'EmailType' AND e.enumlabel = 'SAFE_ALERT'`);
      if (hasType === "0") throw new Blocked("this schema has no SAFE_ALERT mail type");
      await sleep(3_000);
      const list = alertEvents(ctx);
      const events = new Set(list.map(([k]) => k.split(":")[1]));
      const notSent = list.filter(([, s]) => s !== "SENT");
      const want = ["safe_created", "proposed", "signed", "executed", "owners_changed", "key_registered", "key_replaced"];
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
      // The Safe the old code created (address-confirm uses it after the new create flow).
      if (ctx.state.safeId) ctx.state.oldSafe = S(ctx);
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
    title: "rollback procedure: the old code cannot list e-mails with a SAFE_ALERT row; after the documented deletion it can",
    async run(ctx) {
      // The procedure is taken from the repository's README ("Before rolling back …"), not copied here.
      const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
      const para = readme.split(/\n\s*\n/).find((p) => /roll(ing)? back/i.test(p) && /SAFE_ALERT/.test(p));
      const sqlText = para?.match(/`(DELETE FROM[^`]+)`/)?.[1];
      expect(sqlText, "README.md documents no DELETE of SAFE_ALERT rows before a rollback");
      ctx.sql(`INSERT INTO "Email" (id, "fundId", type, "toEmail", "idempotencyKey", status, subject, "bodyText", "sentAt", "updatedAt")
               VALUES ('e2e-alert-row', ${q(ctx.fundId)}, 'SAFE_ALERT', ${q(ctx.people.A.email)}, 'SAFE_ALERT:e2e:smoke', 'SENT', 'Safe', 'e2e', now(), now())
               ON CONFLICT DO NOTHING`);
      const enumError = /Invalid `prisma\.[^\n]*\n(?:[^\n]*\n){0,4}?[^\n]*(not found in enum[^\n]*)/;
      const visitEmails = async () => {
        const start = ctx.appLog ? readFileSync(ctx.appLog, "utf8").length : 0;
        const issues = ctx.ui.A.p.issues.length;
        const r = await ctx.ui.A.visit("/emails");
        await sleep(1_000);
        const serverErr = ctx.appLog ? readFileSync(ctx.appLog, "utf8").slice(start).match(enumError) : null;
        return { r, serverErr, pageErrors: ctx.ui.A.p.issues.slice(issues) };
      };
      // 1. With the row: the known limit of the old code.
      const withRow = await visitEmails();
      expect(withRow.serverErr || withRow.pageErrors.length || withRow.r.broken, "the old code listed e-mails with a SAFE_ALERT row: the documented limit no longer holds (update the README)");
      // The page error of this step is the documented limit, not a finding of this flow.
      ctx.ui.A.p.issues.splice(ctx.ui.A.p.issues.length - withRow.pageErrors.length);
      // 2. The documented deletion, then the same page.
      const rows = Number(ctx.sql(`SELECT count(*) FROM "Email" WHERE type::text = 'SAFE_ALERT'`));
      ctx.sql(sqlText);
      expect(Number(ctx.sql(`SELECT count(*) FROM "Email" WHERE type::text = 'SAFE_ALERT'`)) === 0, "SAFE_ALERT rows left after the documented deletion");
      const after = await visitEmails();
      expect(!after.serverErr && !after.pageErrors.length && !after.r.broken && /^[23]/.test(String(after.r.status)), `after the deletion /emails still fails: ${after.serverErr?.[1] ?? after.pageErrors[0] ?? after.r.status}`);
      const acc = await ctx.ui.A.visit("/accounts");
      expect(/^[23]/.test(String(acc.status)) && !acc.broken, `/accounts: ${acc.status}`);
      return `known limit of the old code (README): with a SAFE_ALERT row /emails fails (${withRow.serverErr ? withRow.serverErr[1].trim() : withRow.pageErrors[0]?.slice(0, 80) ?? "error page"}); after the documented \`${sqlText}\` (${rows} row(s)) /emails and /accounts work`;
    },
  },
];

/** Helpers shared with sign-flows.mjs. */
export const H = {
  expect, q, sameSet, lower, newKey, randomAddress, activeSigner, signerRows, waitNonce, forkSend, fundWxdai, rowAt, checkFacts, S,
  proposeTransfer, signChecked, signAndExpectExecuted, needSafe, stepUp, withdrawOpen, proofRow, logSize, logSince, BREAD,
};
