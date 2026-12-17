// SPDX-License-Identifier: AGPL-3.0-or-later
// "Change on Gnosis only" on the rig, in Chrome with virtual passkeys. Run
// after walk.mjs and pairs.mjs (Admin4 then has a signer on both chains),
// with env.sh sourced. It makes its own account "Celo E2E G" (Owner, Admin2,
// Admin3; 2 to sign) through the services and activates it on Celo.
//  a. The chains differ (a pair adding Admin4: Gnosis runs, the Celo half is
//     rejected). Removing Admin3 from the Gnosis signers tab is refused as a
//     pair (chains_differ) with "Change on Gnosis only"; the signing dialog
//     opens marked "Gnosis only"; two approvals; Gnosis changes, Celo not; the
//     Celo page asks to match; the match makes them equal.
//  b. Admin6 registers a new signing passkey (no contract on Celo yet) and the
//     relayer has no CELO: adding Admin6 gives celo_signer; Gnosis only works;
//     the match first says the relayer lacks CELO, then works once funded.
// Each step is read back on both forks and in the database. Screenshots:
// /tmp/<E2E_SHOT_PREFIX or lc3-e2e>-G*.png. Exit code 1 if a check fails.
import { execFileSync } from "node:child_process";
import { createPublicClient, getAddress, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import * as U from "./lib/ui.mjs";

const repo = new URL("../..", import.meta.url).pathname;
const OWNER = "owner.alpha@example.org";
const A2 = "admin2.alpha@example.org";
const A3 = "admin3.alpha@example.org";
const A4 = "admin4.alpha@example.org";
const A6 = "admin6.alpha@example.org";
const NAME = "Celo E2E G";
const failures = [];
const check = (what, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures.push(what);
};
const tsx = (script, ...args) =>
  execFileSync("npx", ["tsx", `scripts/celo-e2e/${script}`, ...args], {
    cwd: repo,
    env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${repo}scripts/celo-e2e/service-shim.cjs` },
    encoding: "utf8",
  });
const json = (out) => JSON.parse(out.split("\n").find((l) => l.startsWith("{")));
const db = () => json(tsx("rows.mts", NAME));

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
// Same owners as a set: Safe keeps owners as a linked list, so the order on each chain
// depends on the order of the changes there (a match does not reorder).
const ownerSet = (o) => JSON.stringify(o.map((x) => x.toLowerCase()).sort());
const equal = (s) => ownerSet(s.g.owners) === ownerSet(s.c.owners) && s.g.threshold === s.c.threshold;
async function anvil(rpc, method, params) {
  if (!/^http:\/\/127\.0\.0\.1:/.test(rpc)) throw new Error(`not a local node: ${rpc}`);
  const res = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()).result;
}
const txt = (s) => s.replace(/\s+/g, " ").trim();

// --- page actions -----------------------------------------------------------

async function openChange(p, G, change) {
  const { page } = p;
  await U.openSafe(p, G, "?tab=signers");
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
}

/** The pair is refused: reads the notice, presses "Change on Gnosis only", signs in the dialog that opens. */
async function gnosisOnly(p, shot) {
  const { page } = p;
  const blocked = page.locator('[data-testid^="pair-blocked-"]').first();
  await blocked.waitFor({ timeout: 60_000 }).catch(() => {});
  const out = { reason: (await blocked.getAttribute("data-testid").catch(() => "")) ?? "" };
  out.text = txt(await blocked.innerText().catch(() => ""));
  await U.shot(p, `${shot}-blocked`);
  if (!out.reason) return out;
  await blocked.getByRole("button", { name: /^Change on Gnosis only$/ }).click();
  await U.stepUp(p, 5000);
  const sign = page.locator("[role=dialog]").last().getByRole("button", { name: U.T.signWithPasskey });
  out.dialogOpened = await sign.waitFor({ timeout: 60_000 }).then(() => true, () => false);
  out.marked = (await page.locator('[data-testid="sign-gnosis-only"]').count()) > 0;
  await U.shot(p, `${shot}-sign-dialog`);
  if (out.dialogOpened) out.sign = await U.signTopDialog(p);
  return out;
}

async function match(p, celoId) {
  const { page } = p;
  await U.openSafe(p, celoId);
  const warn = page.locator('[data-testid="drift-warning"]');
  await warn.getByRole("button", { name: /^Match Celo to Gnosis$/ }).click();
  await U.sleep(800);
  const d = page.locator("[role=dialog]").last();
  await d.getByRole("button", { name: /^Match Celo to Gnosis$/ }).click();
  await U.stepUp(p, 5000);
  const sign = page.getByRole("button", { name: U.T.signWithPasskey }).first();
  const alert = d.locator("[role=alert]").first();
  await Promise.race([sign.waitFor({ timeout: 60_000 }), alert.waitFor({ timeout: 60_000 })]).catch(() => {});
  if (!(await sign.count())) {
    const error = txt(await alert.innerText().catch(() => "(nothing)"));
    await page.keyboard.press("Escape");
    return { error };
  }
  return U.signTopDialog(p);
}

const drift = async (p, safeId) => {
  await U.openSafe(p, safeId);
  return txt(await p.page.locator('[data-testid="drift-warning"]').innerText().catch(() => ""));
};
const pendingNonce = (chainId) => db().rows.find((x) => x.chainId === chainId && x.status === "PENDING")?.nonce;

// --- run --------------------------------------------------------------------

const created = json(tsx("create-safe.mts", NAME, "2", [OWNER, A2, A3].join(",")));
tsx("activate.mts", "start", created.safeId, OWNER);
const start = db();
const G = start.gnosis.id;
const C = start.celo?.id;
const address = getAddress(start.gnosis.address);
check("G active on both networks", start.gnosis.status === "ACTIVE" && start.celo?.status === "ACTIVE");
const relayer = privateKeyToAccount(process.env.SAFE_RELAYER_PRIVATE_KEY).address;

const browser = await U.launch({ headed: process.argv.includes("--headed") });
try {
  const people = {};
  for (const email of [OWNER, A2, A4, A6]) {
    const p = await U.person(browser, email);
    await U.login(p);
    await p.page.goto(`${U.FUND}/accounts`);
    await p.page.getByText("Your signing passkey").first().waitFor({ timeout: 90_000 });
    if (email !== A6 && (await p.page.getByRole("button", { name: U.T.createSigningKey }).count()) > 0) await U.registerSigningKey(p);
    await p.save();
    people[email] = p;
  }
  const o = people[OWNER];
  const a2 = people[A2];

  // a. the chains differ: a pair adding Admin4 runs on Gnosis, its Celo half is rejected
  await openChange(o, G, { add: "Test Admin4" });
  await U.signTopDialog(o);
  await U.approvePairSide(o, 42220);
  await U.openSafe(a2, G);
  await U.approvePairSide(a2, 100);
  await U.openSafe(a2, C);
  await a2.page.locator("#pending").getByRole("button", { name: /^Reject$/ }).last().click();
  await U.sleep(800);
  await a2.page.locator("[role=dialog]").last().getByRole("button", { name: /^Propose rejection$/ }).click();
  await U.stepUp(a2, 5000);
  await U.signTopDialog(a2);
  check("a: owner approves the Celo rejection", !(await U.signPending(o, C, pendingNonce(42220))).error);
  let s0 = await both(address);
  check("a: the chains differ", !equal(s0), `${s0.g.owners.length}/${s0.c.owners.length}`);

  await openChange(o, G, { remove: "Test Admin3" });
  const ga = await gnosisOnly(o, "Ga");
  check("a: the pair is refused because the chains differ", ga.reason === "pair-blocked-chains_differ", ga.text);
  check("a: the signing dialog opens, marked Gnosis only", ga.dialogOpened === true && ga.marked === true);
  check("a: owner signs", Boolean(ga.sign?.ok));
  let r = db().rows.find((x) => x.chainId === 100 && x.status === "PENDING");
  check("a: database: one Gnosis row, scope gnosis_only, no pair", r && r.pairId === null && r.kind === "REMOVE_OWNER" && r.scope === "gnosis_only");
  check("a: Admin2 signs on Gnosis", !(await U.signPending(a2, G, r?.nonce)).error);
  let s = await both(address);
  check("a: Gnosis ran, Celo unchanged", s.g.nonce === s0.g.nonce + 1 && s.g.owners.length === s0.g.owners.length - 1 && JSON.stringify(s.c) === JSON.stringify(s0.c));
  const warning = await drift(o, C);
  await U.shot(o, "Ga-celo-asks-to-match");
  check("a: the Celo page asks to match", /Match Celo to Gnosis/.test(warning), warning);
  check("a: owner proposes the match", Boolean((await match(o, C)).ok));
  check("a: Admin2 signs the match", !(await U.signPending(a2, C, pendingNonce(42220))).error);
  s = await both(address);
  check("a: both networks equal", equal(s), s.c.owners.join(","));
  check("a: the warning is gone", (await drift(o, C)) === "");

  // b. a new passkey without a contract on Celo, the relayer without CELO
  const a6 = people[A6];
  if ((await a6.page.getByRole("button", { name: U.T.createSigningKey }).count()) > 0) await U.registerSigningKey(a6);
  await a6.save();
  await anvil(process.env.E2E_CELO_RPC, "anvil_setBalance", [relayer, "0x0"]);
  s0 = await both(address);
  await openChange(o, G, { add: "Test Admin6" });
  const gb = await gnosisOnly(o, "Gb");
  check("b: the pair is refused because the new key cannot be set up on Celo", gb.reason === "pair-blocked-celo_signer", gb.text);
  check("b: the signing dialog opens, marked Gnosis only; owner signs", gb.dialogOpened === true && gb.marked === true && Boolean(gb.sign?.ok));
  r = db().rows.find((x) => x.chainId === 100 && x.status === "PENDING");
  check("b: database: scope gnosis_only, no pair", r && r.pairId === null && r.scope === "gnosis_only");
  check("b: Admin2 signs on Gnosis", !(await U.signPending(a2, G, r?.nonce)).error);
  s = await both(address);
  check("b: Gnosis ran, Celo unchanged", s.g.nonce === s0.g.nonce + 1 && JSON.stringify(s.c) === JSON.stringify(s0.c));
  const unfunded = await match(o, C);
  await U.shot(o, "Gb-match-without-celo");
  check("b: the match says the relayer lacks CELO", /does not have enough CELO/.test(unfunded.error ?? ""), unfunded.error);
  await anvil(process.env.E2E_CELO_RPC, "anvil_setBalance", [relayer, "0x56BC75E2D63100000"]);
  check("b: owner proposes the match once funded", Boolean((await match(o, C)).ok));
  check("b: Admin2 signs the match", !(await U.signPending(a2, C, pendingNonce(42220))).error);
  s = await both(address);
  check("b: both networks equal", equal(s), s.c.owners.join(","));
  for (const p of Object.values(people)) await p.save();
} finally {
  await browser.close();
}
console.log(failures.length ? `FAILED: ${failures.join("; ")}` : "all checks passed");
process.exit(failures.length ? 1 : 0);
