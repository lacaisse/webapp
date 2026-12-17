// SPDX-License-Identifier: AGPL-3.0-or-later
// Celo with the signing host on (SIGNING_HOST), on a rig brought up with
// E2E_SIGNING_HOST=sign.localhost (up.sh): every passkey signature is made on
// http://sign.localhost:3000, never on the fund pages. Run on a fresh rig
// (the keys of walk.mjs / pairs.mjs are for the fund host and cannot sign there).
//  1. Owner, Admin2, Admin3 and Admin4 register their signing key on the
//     signing host (/key/<fundId>): rpID = sign.localhost.
//  2. Account "Celo E2E H": a 2-of-2 Safe of Owner and Admin2 (no address
//     seal), Admin3 added on Gnosis (the proposer is sent to /t/<id>, Admin2
//     signs there), Celo switched on, the Gnosis address confirmed, the
//     activation started on the fund page.
//  3. Activation approval: the Celo panel links to /t/<activation tx>; both
//     founders approve there; the account is deployed on Celo and read back.
//  4. A paired owner change (add Admin4): the pair dialog shows one link per
//     network; each owner signs Gnosis on /t/<id>, the done state offers
//     "Sign on Celo too", which leads to the Celo side; both chains read back.
//  5. One CELO send from the Celo account (CELO set on the local fork with
//     anvil_setBalance), signed by two owners on /t/<id>. The relayer has no
//     CELO at the second signature: "signed, not sent yet"; it gets CELO
//     back, Retry on the fund page; the recipient's balance read back.
// Screenshots: /tmp/<E2E_SHOT_PREFIX or lc3-e2e>-H*.png. Exit code 1 if a check fails.
import { execFileSync } from "node:child_process";
import { createPublicClient, getAddress, http, parseAbi, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import * as U from "./lib/ui.mjs";

const repo = new URL("../..", import.meta.url).pathname;
const SIGN = process.env.E2E_SIGN_URL;
if (!SIGN || !process.env.SIGNING_HOST) {
  console.error("signing-host.mjs needs a rig brought up with E2E_SIGNING_HOST=sign.localhost (see README)");
  process.exit(2);
}
const SIGN_HOST = new URL(SIGN).host;
const FUND_ID = process.env.E2E_FUND_ID ?? "seed-synthetic-fund-alpha";
const NAME = "Celo E2E H";
const OWNER = "owner.alpha@example.org";
const A2 = "admin2.alpha@example.org";
const A3 = "admin3.alpha@example.org";
const A4 = "admin4.alpha@example.org";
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
  if (!(await c.getCode({ address }))) return { deployed: false };
  return {
    deployed: true,
    owners: (await read("getOwners")).map((o) => getAddress(o)),
    threshold: Number(await read("getThreshold")),
    nonce: Number(await read("nonce")),
  };
}
const ownerSet = (o) => JSON.stringify((o ?? []).map((x) => x.toLowerCase()).sort());
async function anvil(rpc, method, params) {
  if (!/^http:\/\/127\.0\.0\.1:/.test(rpc)) throw new Error(`not a local node: ${rpc}`);
  const res = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()).result;
}
const flat = (s) => (s ?? "").replace(/\s+/g, " ").trim();

// --- the signing host -------------------------------------------------------

/** Opens a signing-host URL; a first visit goes through the auth host's login and the exchange. */
async function onHost(p, url) {
  const { page } = p;
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto(url).catch(() => {});
    await page.waitForURL((u) => u.host === SIGN_HOST || /login/.test(u.pathname), { timeout: 60_000 }).catch(() => {});
    if (new URL(page.url()).host === SIGN_HOST) {
      await page.waitForLoadState("networkidle").catch(() => {});
      return;
    }
    const email = page.locator("input[name=email], #email").first();
    await email.waitFor({ timeout: 60_000 });
    await U.hydrated(page, "form button[type=submit]");
    await U.sleep(800);
    await email.fill(p.email);
    await page.locator("input[name=password], #password").first().fill(U.PASSWORD);
    await page.getByRole("button", { name: U.T.signIn }).click();
    await page.waitForURL((u) => u.host === SIGN_HOST, { timeout: 90_000 }).catch(() => {});
    if (new URL(page.url()).host === SIGN_HOST) {
      await page.waitForLoadState("networkidle").catch(() => {});
      return;
    }
  }
  throw new Error(`${p.email} could not reach ${url}`);
}

/** /key/<fundId> on the signing host: register the first key (step-up), wait for the done state. */
async function registerOnHost(p) {
  const { page } = p;
  await onHost(p, `${SIGN}/key/${FUND_ID}`);
  const start = page.locator('[data-testid="key-start"]');
  await start.waitFor({ timeout: 60_000 });
  await U.hydrated(page, '[data-testid="key-start"]');
  await start.click();
  await U.stepUp(p, 10_000);
  const done = page.locator('[data-testid="key-done"]');
  const err = page.locator('[data-testid="key-error"], [data-testid="key-network"], [data-testid="key-cancelled"]');
  await Promise.race([done.waitFor({ timeout: 180_000 }), err.first().waitFor({ timeout: 180_000 })]).catch(() => {});
  if (!(await done.count())) throw new Error(`key registration on the signing host refused: ${flat(await err.first().innerText().catch(() => "?"))}`);
  const rpIds = (await p.credentials()).map((c) => c.rpId);
  return rpIds;
}

/** On /t/<id>: wait for the state, press Sign, wait for the outcome. */
async function signHere(p, shotName) {
  const { page } = p;
  const any = page.locator('[data-testid="sign-confirm"], [data-testid="sign-blocked"], [data-testid^="signing-problem-"], [data-testid="signing-signed"], [data-testid="signing-executed"]');
  await any.first().waitFor({ timeout: 90_000 });
  await U.hydrated(page, '[data-testid="sign-confirm"]').catch(() => {});
  if (shotName) await U.shot(p, shotName);
  // What the ready page shows (read once the browser's check is done).
  const text = flat(await page.locator("main").innerText());
  const celoMatch = (await page.locator('[data-testid="signing-celo-match"]').count()) > 0;
  const explorers = await page.locator("main a[href^='https://']").evaluateAll((as) => [...new Set(as.map((a) => new URL(a.href).hostname))]);
  if (!(await page.locator('[data-testid="sign-confirm"]').count())) {
    return { error: flat(await page.locator("main").innerText()).slice(0, 300) };
  }
  const before = p.assertions.length;
  await page.locator('[data-testid="sign-confirm"]').click();
  const outcome = page.locator('[data-testid="signing-signed"], [data-testid="signing-executed"], [data-testid="signing-not-sent"], [data-testid^="signing-problem-"], [data-testid="signing-cancelled"], main [role=alert]');
  await outcome.first().waitFor({ timeout: 180_000 });
  const executed = (await page.locator('[data-testid="signing-executed"]').count()) > 0;
  const notSent = (await page.locator('[data-testid="signing-not-sent"]').count()) > 0;
  const signed = executed || notSent || (await page.locator('[data-testid="signing-signed"]').count()) > 0;
  const next = page.locator('[data-testid="signing-next-side"] a');
  return {
    text,
    celoMatch,
    explorers,
    ok: signed,
    executed,
    notSent: notSent ? flat(await page.locator('[data-testid="signing-not-sent"]').innerText()) : null,
    ceremonies: p.assertions.length - before,
    next: (await next.count()) ? { href: await next.getAttribute("href"), text: flat(await next.innerText()) } : null,
    error: signed ? null : flat(await outcome.first().innerText().catch(() => "")),
    url: page.url(),
  };
}

// --- run ----------------------------------------------------------------------

const browser = await U.launch({ headed: process.argv.includes("--headed") });
try {
  const people = {};
  for (const email of [OWNER, A2, A3, A4]) {
    const p = await U.person(browser, email);
    await U.login(p);
    const rpIds = await registerOnHost(p);
    check(`1: ${email.split("@")[0]} has a key for the signing host`, rpIds.some((id) => id === new URL(SIGN).hostname), rpIds.join(","));
    await p.save();
    people[email] = p;
  }
  const o = people[OWNER];
  const a2 = people[A2];

  // 2. The account, a third signer on Gnosis, Celo on, address confirmed, activation started.
  const h = service("legacy-safe.mts", NAME, "2", OWNER, A2);
  console.log("2: Safe", h.address);
  await U.openSafe(o, h.safeId, "?tab=signers");
  await o.page.getByRole("button", { name: U.T.addOwner }).click();
  await U.sleep(1000);
  {
    const d = o.page.locator("[role=dialog]").last();
    await d.getByRole("radio", { name: U.T.teamMember }).click().catch(() => {});
    const sel = d.locator("select").first();
    const options = await sel.locator("option").evaluateAll((os) => os.map((x) => ({ v: x.value, t: x.textContent })));
    await sel.selectOption(options.find((x) => x.v && x.t.includes("Test Admin3")).v);
    await d.getByRole("button", { name: U.T.propose }).click();
    await U.stepUp(o, 5000);
  }
  // A single transaction with the host on: the proposer is sent to its signing page.
  await o.page.waitForURL((u) => u.host === SIGN_HOST && /^\/t\//.test(u.pathname), { timeout: 120_000 }).catch(() => {});
  check("2: proposing a single Gnosis change leads to /t/<id> on the signing host", new URL(o.page.url()).host === SIGN_HOST, o.page.url());
  let r = await signHere(o);
  check("2: Owner signs the added signer there", r.ok && r.ceremonies === 1, JSON.stringify({ ...r, text: undefined }));
  const addA3 = db().rows.find((x) => x.chainId === 100 && x.status === "PENDING");
  await onHost(a2, `${SIGN}/t/${addA3.id}`);
  r = await signHere(a2);
  check("2: Admin2 signs it on the signing host and it executes", r.executed, JSON.stringify({ ...r, text: undefined }));

  await o.page.goto(`${U.FUND}/settings?tab=token`);
  await U.hydrated(o.page, "main button");
  const sw = o.page.getByRole("switch").last();
  if ((await sw.getAttribute("aria-checked")) !== "true") await sw.click();
  await U.stepUp(o, 4000);
  await U.sleep(2500);
  await U.openSafe(o, h.safeId, "?chain=celo");
  await o.page.locator('[data-testid="celo-confirm-gnosis-first"]').click();
  await o.page.waitForURL((u) => !u.search.includes("chain=celo"), { timeout: 30_000 });
  await U.hydrated(o.page, '[data-testid="confirm-address-open"]');
  await o.page.locator('[data-testid="confirm-address-open"]').click();
  await o.page.locator('[data-testid="confirm-address-value"]').waitFor({ timeout: 60_000 });
  const dialog = o.page.getByRole("dialog");
  await dialog.getByRole("checkbox").first().click();
  await dialog.locator('[data-testid="confirm-address-submit"]').click();
  await U.stepUp(o, 5000);
  await o.page.locator('[data-testid="address-unproven"]').waitFor({ state: "detached", timeout: 60_000 }).catch(() => {});
  await U.openSafe(o, h.safeId, "?chain=celo");
  await o.page.locator("main").getByRole("button", { name: /^Start activation$/ }).click();
  await U.stepUp(o, 5000);
  await U.sleep(4000);

  // 3. The activation approval on the signing host.
  const actId = db().rows.find((x) => x.chainId === 42220 && x.kind === "MATCH_OWNERS" && x.status === "PENDING")?.id;
  check("3: an activation transaction waits for approvals", Boolean(actId));
  for (const [i, email] of [OWNER, A2].entries()) {
    const p = people[email];
    await U.openSafe(p, h.safeId, "?chain=celo");
    const link = p.page.locator('[data-testid="celo-approve-on-host"]');
    await link.waitFor({ timeout: 60_000 });
    const href = await link.getAttribute("href");
    check(`3: ${email.split("@")[0]}'s panel links to /t/<activation tx>`, href === `${SIGN}/t/${actId}`, href);
    check(`3: no local signing dialog on the fund page`, (await p.page.getByRole("button", { name: U.T.signWithPasskey }).count()) === 0);
    if (i === 0) await U.shot(p, "H3-panel-link");
    await link.click();
    await p.page.waitForURL((u) => u.host === SIGN_HOST, { timeout: 60_000 });
    r = await signHere(p, i === 0 ? "H3-activation-signing-page" : null);
    if (i === 0) {
      check("3: the page names Celo (42220) and the match", /Celo \(chain 42220\)/.test(r.text) && r.celoMatch, r.text.slice(0, 200));
    }
    const { text: _t, ...shown } = r;
    void _t;
    check(`3: ${email.split("@")[0]} approves on the signing host`, r.ok && r.ceremonies === 1, JSON.stringify(shown));
    if (i === 1) check("3: the second approval deploys it", r.executed, JSON.stringify({ ...r, text: undefined }));
    const back = p.page.locator('a[data-testid="signing-back"]');
    check("3: the way back is the Gnosis page's Celo view", ((await back.getAttribute("href").catch(() => "")) ?? "").endsWith(`/accounts/safes/${h.safeId}?chain=celo`));
    await p.save();
  }
  await U.sleep(4000);
  let g = await chain(process.env.E2E_GNOSIS_RPC, getAddress(h.address));
  let c = await chain(process.env.E2E_CELO_RPC, getAddress(h.address));
  console.log("3: gnosis", JSON.stringify(g), "celo", JSON.stringify(c));
  check("3: Celo has the Gnosis signers and threshold", c.deployed && ownerSet(c.owners) === ownerSet(g.owners) && c.threshold === g.threshold && c.nonce === 1);
  const celoRow = db().celo;
  check("3: the Celo row is ACTIVE", celoRow?.status === "ACTIVE", JSON.stringify(celoRow));

  // 4. A paired change: add Admin4 on both networks.
  await U.openSafe(o, h.safeId, "?tab=signers");
  await o.page.getByRole("button", { name: U.T.addOwner }).click();
  await U.sleep(1000);
  {
    const d = o.page.locator("[role=dialog]").last();
    await d.getByRole("radio", { name: U.T.teamMember }).click().catch(() => {});
    const sel = d.locator("select").first();
    const options = await sel.locator("option").evaluateAll((os) => os.map((x) => ({ v: x.value, t: x.textContent })));
    await sel.selectOption(options.find((x) => x.v && x.t.includes("Test Admin4")).v);
    await d.getByRole("button", { name: U.T.propose }).click();
    await U.stepUp(o, 5000);
  }
  const gLink = o.page.locator('[data-testid="pair-approve-100"]').last();
  await gLink.waitFor({ timeout: 120_000 });
  const pair = db().rows.filter((x) => x.pairId && x.status === "PENDING");
  const gSide = pair.find((x) => x.chainId === 100);
  const cSide = pair.find((x) => x.chainId === 42220);
  check("4: one pair, a side on each network", Boolean(gSide && cSide && gSide.pairId === cSide.pairId));
  check("4: the pair dialog stays on the fund page (no redirect)", new URL(o.page.url()).host !== SIGN_HOST);
  check("4: Gnosis link", (await gLink.getAttribute("href")) === `${SIGN}/t/${gSide.id}`);
  check("4: Celo link", (await o.page.locator('[data-testid="pair-approve-42220"]').last().getAttribute("href")) === `${SIGN}/t/${cSide.id}`);
  check("4: the dialog says where signing happens", /You sign on sign\.localhost/.test(flat(await o.page.locator("[role=dialog]").last().innerText())));
  await o.page.locator("[role=dialog]").last().screenshot({ path: `/tmp/${process.env.E2E_SHOT_PREFIX || "lc3-e2e"}-H4-pair-dialog.png` });
  await U.shot(o, "H4-pair-dialog-page");
  await gLink.click();
  await o.page.waitForURL((u) => u.host === SIGN_HOST, { timeout: 60_000 });
  r = await signHere(o);
  check("4: Owner signs the Gnosis side", r.ok && r.ceremonies === 1, JSON.stringify({ ...r, text: undefined }));
  check("4: the done state offers the Celo side", r.next?.href === `${SIGN}/t/${cSide.id}` && /Celo/.test(r.next?.text ?? ""), JSON.stringify(r.next));
  await U.shot(o, "H4-done-next-celo");
  await o.page.locator('[data-testid="signing-next-side"] a').click();
  await o.page.waitForURL((u) => u.pathname === `/t/${cSide.id}`, { timeout: 60_000 });
  r = await signHere(o, "H4-celo-side");
  check("4: Owner signs the Celo side from the link", r.ok && r.ceremonies === 1 && r.next === null, JSON.stringify({ ...r, text: undefined }));
  // Admin2 starts from the Gnosis side's link.
  await onHost(a2, `${SIGN}/t/${gSide.id}`);
  r = await signHere(a2);
  check("4: Admin2's Gnosis signature executes it", r.executed, JSON.stringify({ ...r, text: undefined }));
  check("4: and offers the Celo side to Admin2 too", r.next?.href === `${SIGN}/t/${cSide.id}`, JSON.stringify(r.next));
  await a2.page.locator('[data-testid="signing-next-side"] a').click();
  await a2.page.waitForURL((u) => u.pathname === `/t/${cSide.id}`, { timeout: 60_000 });
  r = await signHere(a2);
  check("4: Admin2's Celo signature executes it", r.executed, JSON.stringify({ ...r, text: undefined }));
  // Admin3 is an owner but signed nothing; the Gnosis side is done: nothing to offer.
  await U.sleep(4000);
  g = await chain(process.env.E2E_GNOSIS_RPC, getAddress(h.address));
  c = await chain(process.env.E2E_CELO_RPC, getAddress(h.address));
  console.log("4: gnosis", JSON.stringify(g), "celo", JSON.stringify(c));
  check("4: Admin4 added on both networks, same signers", g.owners.length === 4 && ownerSet(g.owners) === ownerSet(c.owners) && g.threshold === c.threshold);

  // 5. A CELO send from the Celo account.
  const to = privateKeyToAccount(generatePrivateKey()).address;
  await anvil(process.env.E2E_CELO_RPC, "anvil_setBalance", [getAddress(h.address), `0x${parseEther("5").toString(16)}`]);
  await U.openSafe(o, celoRow.id);
  await o.page.getByRole("button", { name: /^Propose transfer$/ }).first().click();
  {
    const d = o.page.locator("[role=dialog]").last();
    await d.locator(`#safe-transfer-to-${celoRow.id}`).fill(to);
    const tok = d.locator(`#safe-transfer-token-${celoRow.id}`);
    if (await tok.count()) {
      const opts = await tok.locator("option").evaluateAll((os) => os.map((x) => ({ v: x.value, t: x.textContent })));
      const celo = opts.find((x) => /^CELO/.test(x.t ?? ""));
      if (celo) await tok.selectOption(celo.v);
    }
    await d.locator(`#safe-transfer-amount-${celoRow.id}`).fill("1.5");
    await d.getByRole("button", { name: U.T.propose }).click();
    await U.stepUp(o, 5000);
  }
  await o.page.waitForURL((u) => u.host === SIGN_HOST && /^\/t\//.test(u.pathname), { timeout: 120_000 }).catch(() => {});
  check("5: proposing the send leads to /t/<id>", new URL(o.page.url()).host === SIGN_HOST, o.page.url());
  r = await signHere(o, "H5-celo-send");
  check("5: the page shows Celo (42220), 1.5 CELO and celoscan", /Celo \(chain 42220\)/.test(r.text) && /1\.5 CELO/.test(r.text) && r.explorers.some((h) => h === "celoscan.io") && !r.explorers.some((h) => h === "gnosisscan.io"), `${r.explorers} ${r.text.slice(0, 200)}`);
  check("5: Owner signs the send", r.ok && r.ceremonies === 1);
  const send = db().rows.find((x) => x.chainId === 42220 && x.kind === "TOKEN_TRANSFER");
  // The relayer has no CELO when Admin2 signs: the signature is stored, the
  // page says "signed, not sent yet" (not an error); the fund page retries.
  const relayer = privateKeyToAccount(process.env.SAFE_RELAYER_PRIVATE_KEY).address;
  await anvil(process.env.E2E_CELO_RPC, "anvil_setBalance", [relayer, "0x0"]);
  await onHost(a2, `${SIGN}/t/${send.id}`);
  r = await signHere(a2);
  await U.shot(a2, "H5-signed-not-sent");
  check("5: no CELO for fees: 'signed, not sent yet', not an error", r.ok && !r.executed && /Signed, not sent yet/.test(r.notSent ?? "") && /run out of funds/.test(r.notSent ?? "") && /page on alpha\.[a-z.]+/.test(r.notSent ?? ""), JSON.stringify({ ...r, text: undefined }));
  let row = db().rows.find((x) => x.id === send.id);
  check("5: database: two signatures, PENDING with relayer_no_gas", row?.status === "PENDING" && row?.signers?.length === 2 && /^relayer_no_gas:/.test(row?.errorMessage ?? ""), JSON.stringify(row));
  await anvil(process.env.E2E_CELO_RPC, "anvil_setBalance", [relayer, "0x56BC75E2D63100000"]);
  await U.openSafe(a2, celoRow.id);
  // Opening the fund page syncs it, and the sync sends what has its
  // signatures (sync.ts); otherwise the card offers Retry.
  row = db().rows.find((x) => x.id === send.id);
  let how = "the page's sync";
  if (row?.status !== "EXECUTED") {
    const retry = a2.page.locator("#pending").getByRole("button", { name: /^Retry/ });
    await retry.first().waitFor({ timeout: 30_000 }).catch(() => {});
    if (await retry.count()) {
      how = "Retry";
      await retry.first().click();
      await U.stepUp(a2, 4000);
    }
    await U.sleep(8000);
    row = db().rows.find((x) => x.id === send.id);
  }
  check(`5: once the relayer has CELO again the fund page sends it (${how})`, row?.status === "EXECUTED", JSON.stringify(row));
  await onHost(a2, `${SIGN}/t/${send.id}`);
  await a2.page.locator('[data-testid="signing-executed"], [data-testid^="signing-problem-"]').first().waitFor({ timeout: 60_000 }).catch(() => {});
  await U.shot(a2, "H5-after-send");
  await U.sleep(3000);
  const bal = await createPublicClient({ transport: http(process.env.E2E_CELO_RPC) }).getBalance({ address: to });
  check("5: the recipient holds 1.5 CELO on the Celo fork", bal === parseEther("1.5"), String(bal));
  // The send went out from the fund page: its signing page now says so.
  const decided = await a2.page.locator('[data-testid="signing-problem-notPending"], [data-testid="signing-problem-alreadySigned"]').count();
  check("5: the signing page of the sent transaction says it is decided (or signed by you), not an error", decided === 1, flat(await a2.page.locator("main").innerText()).slice(0, 200));

  for (const p of Object.values(people)) {
    check(`no page errors for ${p.email.split("@")[0]}`, p.errors.length === 0, p.errors.join(" | ").slice(0, 300));
    await p.save();
  }
} finally {
  await browser.close();
}
console.log(failures.length ? `FAILED: ${failures.join("; ")}` : "all checks passed");
process.exit(failures.length ? 1 : 0);
