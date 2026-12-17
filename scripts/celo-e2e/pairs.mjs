// SPDX-License-Identifier: AGPL-3.0-or-later
// Paired signer changes on an account active on Gnosis and Celo, in Chrome
// with virtual passkeys, on account B that walk.mjs leaves active on both
// (Owner, Admin2, Admin3; 2 to sign). Run after walk.mjs, with env.sh sourced.
//  2. Add Admin4 from the Gnosis signers tab: the Gnosis signing dialog opens
//     first, then "Approve on Celo"; Admin2 approves both. One passkey
//     signature per person and network.
//  4. Remove Admin4 while the relayer has no CELO: Gnosis runs, Celo shows
//     relayer_no_gas with a Retry; fund the relayer, Retry, done.
//  6. Reject a pair (both rejections approved, both nonces used); withdraw as
//     the proposer; withdraw as another owner (step-up) while only the
//     proposer signed; after someone else signed one side a third owner gets
//     no Withdraw (a pair goes whole or not at all), the proposer withdraws it.
//  7. Gnosis runs, the Celo side is withdrawn: the warning appears, "Match
//     Celo to Gnosis" on the Celo page (390 px), two approvals, warning gone.
// Each step is read back on both forks and in the database. Screenshots:
// /tmp/<E2E_SHOT_PREFIX or lc3-e2e>-P<step>-*.png. Exit code 1 if a check fails.
import { execFileSync } from "node:child_process";
import { createPublicClient, getAddress, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import * as U from "./lib/ui.mjs";

const repo = new URL("../..", import.meta.url).pathname;
const OWNER = "owner.alpha@example.org";
const A2 = "admin2.alpha@example.org";
const A3 = "admin3.alpha@example.org";
const A4 = "admin4.alpha@example.org";
const NAME = process.argv.find((a) => a.startsWith("--safe="))?.slice(7) ?? "Celo E2E B";
const failures = [];
const check = (what, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures.push(what);
};

function service(script, ...args) {
  const out = execFileSync("npx", ["tsx", `scripts/celo-e2e/${script}`, ...args], {
    cwd: repo,
    env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${repo}scripts/celo-e2e/service-shim.cjs` },
    encoding: "utf8",
  });
  return JSON.parse(out.split("\n").find((l) => l.startsWith("{")));
}
const db = () => service("rows.mts", NAME);

const SAFE_READ = parseAbi([
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
]);
async function chain(rpc, address) {
  const c = createPublicClient({ transport: http(rpc) });
  const read = (functionName) => c.readContract({ address, abi: SAFE_READ, functionName });
  return {
    owners: (await read("getOwners")).map((o) => getAddress(o)),
    threshold: Number(await read("getThreshold")),
    nonce: Number(await read("nonce")),
  };
}
const both = async (address) => ({
  g: await chain(process.env.E2E_GNOSIS_RPC, address),
  c: await chain(process.env.E2E_CELO_RPC, address),
});
async function anvil(rpc, method, params) {
  if (!/^http:\/\/127\.0\.0\.1:/.test(rpc)) throw new Error(`not a local node: ${rpc}`);
  const res = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()).result;
}

// --- page actions -----------------------------------------------------------

/** Proposes from the Gnosis signers tab; signs the networks in `sign` (Gnosis in the dialog that opens first). */
async function propose(p, gnosisId, change, sign) {
  const { page } = p;
  await U.openSafe(p, gnosisId, "?tab=signers");
  if (change.add) {
    await page.getByRole("button", { name: U.T.addOwner }).click();
    await U.sleep(1000);
    const d = page.locator("[role=dialog]").last();
    const sel = d.locator("select").first();
    const options = await sel.locator("option").evaluateAll((os) => os.map((x) => ({ v: x.value, t: x.textContent })));
    await sel.selectOption(options.find((x) => x.v && x.t.includes(change.add)).v);
    await d.getByRole("button", { name: U.T.propose }).click();
  } else {
    const row = page
      .locator("li, div")
      .filter({ hasText: change.remove })
      .filter({ has: page.getByRole("button", { name: /^Remove$/ }) })
      .last();
    await row.getByRole("button", { name: /^Remove$/ }).click();
    await U.sleep(1000);
    await page.locator("[role=dialog]").last().getByRole("button", { name: /^Propose removal$/ }).click();
  }
  await U.stepUp(p, 5000);
  const out = {};
  if (sign.includes(100)) out.g = await U.signTopDialog(p);
  else {
    await page.getByRole("button", { name: U.T.signWithPasskey }).first().waitFor({ timeout: 60_000 }).catch(() => {});
    await page.keyboard.press("Escape");
  }
  if (sign.includes(42220)) out.c = await U.approvePairSide(p, 42220);
  await U.sleep(1500);
  return out;
}

/** "Approve on <network>" on the pair rows of a page. */
async function approve(p, safeId, chains, shot) {
  await U.openSafe(p, safeId);
  const out = {};
  for (const c of chains) {
    out[c] = await U.approvePairSide(p, c);
    await U.sleep(2000);
  }
  if (shot) await U.shot(p, shot);
  return out;
}

async function withdraw(p, safeId) {
  const { page } = p;
  await U.openSafe(p, safeId);
  await page.locator("#pending").getByRole("button", { name: /^Withdraw$/ }).last().click();
  await U.sleep(800);
  const d = page.locator("[role=dialog]").last();
  const dialog = (await d.innerText()).replace(/\s+/g, " ");
  await d.getByRole("button", { name: /^Withdraw proposal$/ }).click();
  const stepUp = await U.stepUp(p, 5000);
  await U.sleep(3000);
  const after = (await page.locator("[role=dialog]").last().innerText().catch(() => "")).replace(/\s+/g, " ");
  await page.keyboard.press("Escape");
  return { dialog, stepUp, after };
}

async function reject(p, safeId) {
  const { page } = p;
  await U.openSafe(p, safeId);
  await page.locator("#pending").getByRole("button", { name: /^Reject$/ }).last().click();
  await U.sleep(800);
  await page.locator("[role=dialog]").last().getByRole("button", { name: /^Propose rejection$/ }).click();
  await U.stepUp(p, 5000);
  const g = await U.signTopDialog(p);
  const c = await U.approvePairSide(p, 42220);
  await U.sleep(1500);
  return { g, c };
}

const driftText = async (p, safeId) => {
  await U.openSafe(p, safeId);
  return (await p.page.locator('[data-testid="drift-warning"]').innerText().catch(() => "")).replace(/\s+/g, " ");
};

// --- run --------------------------------------------------------------------

const browser = await U.launch({ headed: process.argv.includes("--headed") });
try {
  const people = {};
  for (const email of [OWNER, A2, A3, A4]) {
    const p = await U.person(browser, email);
    await U.login(p);
    await p.page.goto(`${U.FUND}/accounts`);
    await p.page.getByText("Your signing passkey").first().waitFor({ timeout: 90_000 });
    if ((await p.page.getByRole("button", { name: U.T.createSigningKey }).count()) > 0) await U.registerSigningKey(p);
    await p.save();
    people[email] = p;
  }
  const o = people[OWNER];
  const a2 = people[A2];
  const start = db();
  const G = start.gnosis.id;
  const C = start.celo.id;
  const address = getAddress(start.gnosis.address);
  check("B active on both networks", start.gnosis.status === "ACTIVE" && start.celo?.status === "ACTIVE");
  // Same owners as a set: each chain's linked-list order follows its own history.
  const ownerSet = (o) => JSON.stringify(o.map((x) => x.toLowerCase()).sort());
  const equal = (s) => ownerSet(s.g.owners) === ownerSet(s.c.owners) && s.g.threshold === s.c.threshold;
  let s0 = await both(address);

  // 2. add Admin4 as a pair
  const n = (p) => p.assertions.length;
  let before = [n(o), n(a2)];
  const p2 = await propose(o, G, { add: "Test Admin4" }, [100, 42220]);
  await U.shot(o, "P2-owner-both");
  check("2: owner signs Gnosis in the first dialog, then Celo", Boolean(p2.g?.ok && p2.c?.ok), JSON.stringify(p2));
  const a2Res = await approve(a2, G, [100, 42220], "P2-admin2-both");
  check("2: Admin2 approves both", Boolean(a2Res[100]?.ok && a2Res[42220]?.ok), JSON.stringify(a2Res));
  check("2: one passkey signature per person and network", n(o) - before[0] === 2 && n(a2) - before[1] === 2, `${n(o) - before[0]},${n(a2) - before[1]}`);
  let s = await both(address);
  check("2: both networks list the same signers, one more", equal(s) && s.g.owners.length === s0.g.owners.length + 1, s.c.owners.join(","));
  check("2: one nonce used on each", s.g.nonce === s0.g.nonce + 1 && s.c.nonce === s0.c.nonce + 1);
  let r = db().rows.filter((x) => x.kind === "ADD_OWNER");
  check("2: database: both sides EXECUTED under one pairId", r.length === 2 && r.every((x) => x.status === "EXECUTED") && r[0].pairId === r[1].pairId);
  const a4Address = s.g.owners.find((x) => !s0.g.owners.includes(x));

  // 4. remove Admin4 while the relayer has no CELO
  const relayer = privateKeyToAccount(process.env.SAFE_RELAYER_PRIVATE_KEY).address;
  s0 = s;
  const p4 = await propose(o, G, { remove: "Test Admin4" }, [100, 42220]);
  check("4: owner signs both", Boolean(p4.g?.ok && p4.c?.ok), JSON.stringify(p4));
  await anvil(process.env.E2E_CELO_RPC, "anvil_setBalance", [relayer, "0x0"]);
  await approve(a2, G, [100, 42220]);
  s = await both(address);
  check("4: Gnosis ran, Celo did not", s.g.nonce === s0.g.nonce + 1 && s.c.nonce === s0.c.nonce, `${s.g.nonce}/${s.c.nonce}`);
  r = db().rows.find((x) => x.chainId === 42220 && x.kind === "REMOVE_OWNER");
  check("4: database: Celo side PENDING with relayer_no_gas", r?.status === "PENDING" && /^relayer_no_gas:/.test(r?.errorMessage ?? ""), r?.errorMessage);
  await a2.page.setViewportSize({ width: 390, height: 900 });
  await U.openSafe(a2, C);
  await U.shot(a2, "P4-celo-no-gas-390");
  const noGas = (await a2.page.locator('[data-testid="row-error-relayer_no_gas"]').innerText().catch(() => "")).trim();
  check("4: the card says the relayer lacks CELO", /does not have enough CELO/.test(noGas), noGas);
  check("4: the card says Gnosis is done, Celo waiting", (await U.bodyText(a2)).includes("Done on Gnosis, waiting on Celo"));
  const retry = a2.page.locator("#pending").getByRole("button", { name: /^Retry/ });
  check("4: a Retry button on the Celo side", (await retry.count()) === 1);
  await anvil(process.env.E2E_CELO_RPC, "anvil_setBalance", [relayer, "0x56BC75E2D63100000"]);
  await retry.first().click();
  await U.stepUp(a2, 4000);
  await U.sleep(8000);
  await U.openSafe(a2, C);
  await U.shot(a2, "P4-celo-retried-390");
  await a2.page.setViewportSize({ width: 1280, height: 900 });
  s = await both(address);
  check("4: after Retry both networks list the same signers, Admin4 gone", equal(s) && !s.c.owners.includes(a4Address));

  // 6. reject a pair
  s0 = s;
  await propose(o, G, { add: "Test Admin4" }, [100, 42220]);
  before = [n(o), n(a2)];
  const rj = await reject(a2, G);
  check("6: Admin2 proposes the rejection and signs both", Boolean(rj.g?.ok && rj.c?.ok), JSON.stringify(rj));
  r = db().rows.filter((x) => x.kind === "REJECTION" && x.status === "PENDING");
  check("6: database: a rejection on each network, one pairId", r.length === 2 && r[0].pairId && r[0].pairId === r[1].pairId);
  const ap6 = await approve(o, G, [100, 42220], "P6-rejected");
  check("6: owner approves both rejections", Boolean(ap6[100]?.ok && ap6[42220]?.ok), JSON.stringify(ap6));
  s = await both(address);
  check("6: both nonces used, signers unchanged", s.g.nonce === s0.g.nonce + 1 && s.c.nonce === s0.c.nonce + 1 && equal(s) && JSON.stringify(s.g.owners) === JSON.stringify(s0.g.owners));
  r = db().rows.filter((x) => x.kind === "ADD_OWNER" && x.nonce === (x.chainId === 100 ? s0.g.nonce : s0.c.nonce));
  check("6: database: the change is SUPERSEDED on both", r.length === 2 && r.every((x) => x.status === "SUPERSEDED"));
  check("6: one passkey signature per person and network", n(o) - before[0] === 2 && n(a2) - before[1] === 2);

  // 6. withdraw as the proposer
  await propose(o, G, { add: "Test Admin4" }, [100, 42220]);
  let w = await withdraw(o, G);
  check("6: the proposer withdraws without step-up", w.stepUp === false);
  check("6: database: nothing open", db().rows.every((x) => x.status !== "PENDING"));

  // 6. withdraw as another owner while only the proposer signed (one side)
  await propose(o, G, { add: "Test Admin4" }, [100]);
  w = await withdraw(people[A3], G);
  check("6: Admin3 withdraws both sides", db().rows.every((x) => x.status !== "PENDING"), w.after);

  // 6. after Admin2 signed the Gnosis side, the pair is withdrawn whole or not at all:
  // Admin3 gets no Withdraw (Reject stays), and nothing changes; the proposer withdraws both.
  await propose(o, G, { add: "Test Admin4" }, []);
  await approve(a2, G, [100]);
  await U.openSafe(people[A3], G);
  const a3Buttons = (await people[A3].page.locator("#pending").getByRole("button").allInnerTexts()).filter(Boolean).join(" | ");
  await U.shot(people[A3], "P6-no-withdraw-for-admin3");
  check("6: Admin3 is offered Reject but no Withdraw", /Reject/.test(a3Buttons) && !/Withdraw/.test(a3Buttons), a3Buttons);
  r = db().rows.filter((x) => x.status === "PENDING");
  check("6: database: both sides still open", r.length === 2);
  w = await withdraw(o, G);
  check("6: the proposer withdraws the whole pair", db().rows.every((x) => x.status !== "PENDING"));

  // 7. Gnosis runs, the Celo side is withdrawn: match Celo to Gnosis
  s0 = await both(address);
  await propose(o, G, { add: "Test Admin4" }, [100, 42220]);
  await approve(a2, G, [100]);
  w = await withdraw(o, C);
  check("7: the withdraw dialog warns the networks will differ", /already done on one network/.test(w.dialog));
  s = await both(address);
  check("7: the networks differ", !equal(s) && s.g.nonce === s0.g.nonce + 1);
  await o.page.setViewportSize({ width: 390, height: 900 });
  const warning = await driftText(o, C);
  await U.shot(o, "P7-celo-warning-390");
  check("7: the warning and its button", /Signers differ between Gnosis and Celo/.test(warning) && /Match Celo to Gnosis/.test(warning), warning);
  const warn = o.page.locator('[data-testid="drift-warning"]');
  await warn.getByRole("button", { name: /^Match Celo to Gnosis$/ }).click();
  await U.sleep(800);
  await o.page.locator("[role=dialog]").last().getByRole("button", { name: /^Match Celo to Gnosis$/ }).click();
  await U.stepUp(o, 5000);
  check("7: owner signs the match", Boolean((await U.signTopDialog(o)).ok));
  await o.page.setViewportSize({ width: 1280, height: 900 });
  r = db().rows.find((x) => x.kind === "MATCH_OWNERS" && x.status === "PENDING");
  await a2.page.setViewportSize({ width: 390, height: 900 });
  check("7: Admin2 signs the match", !(await U.signPending(a2, C, r?.nonce)).error);
  await U.sleep(3000);
  const after = await driftText(a2, C);
  await U.shot(a2, "P7-celo-matched-390");
  await a2.page.setViewportSize({ width: 1280, height: 900 });
  s = await both(address);
  check("7: both networks list the same signers", equal(s), s.c.owners.join(","));
  check("7: the warning is gone", after === "", after);
  for (const p of Object.values(people)) await p.save();
} finally {
  await browser.close();
}
console.log(failures.length ? `FAILED: ${failures.join("; ")}` : "all checks passed");
process.exit(failures.length ? 1 : 0);
