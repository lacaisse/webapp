// SPDX-License-Identifier: AGPL-3.0-or-later
// Scenarios A and B of the Celo activation on the rig (after up.sh, with its
// env.sh sourced), in Chrome with virtual passkeys:
//  A. a 2-of-2 Safe of two passkey founders (as made before today's owner
//     rules, by the app's own deploySafe, with no address seal), a third
//     signer added through the app, Celo switched on; the Celo panel asks to
//     confirm the Gnosis address first (no Start), the owner confirms it with
//     lc2's dialog on the Gnosis page, then activation started, both
//     founders approve.
//  B. a Safe made through "New account" whose signers never changed: one click.
// Each ends with the chain read back from both forks. Screenshots:
// /tmp/lc3-e2e-<case>-*.png. Exit code 1 if a check fails.
import { execFileSync } from "node:child_process";
import { createPublicClient, getAddress, http, parseAbi } from "viem";

import * as U from "./lib/ui.mjs";

const repo = new URL("../..", import.meta.url).pathname;
const OWNER = "owner.alpha@example.org";
const A2 = "admin2.alpha@example.org";
const A3 = "admin3.alpha@example.org";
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

const SAFE_READ = parseAbi([
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function getModulesPaginated(address,uint256) view returns (address[], address)",
]);
async function safeOn(rpc, address) {
  const c = createPublicClient({ transport: http(rpc) });
  const read = (functionName, args = []) => c.readContract({ address, abi: SAFE_READ, functionName, args });
  const slot = async (s) => `0x${(await c.getStorageAt({ address, slot: s })).slice(-40)}`;
  return {
    code: (await c.getCode({ address }))?.length ?? 0,
    owners: (await read("getOwners")).map((o) => getAddress(o)),
    threshold: Number(await read("getThreshold")),
    nonce: Number(await read("nonce")),
    singleton: await slot("0x0"),
    fallback: await slot("0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5"),
    guard: await slot("0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8"),
    modules: (await read("getModulesPaginated", ["0x0000000000000000000000000000000000000001", 10n]))[0],
  };
}
async function compare(tag, address, want) {
  const g = await safeOn(process.env.E2E_GNOSIS_RPC, address);
  const c = await safeOn(process.env.E2E_CELO_RPC, address);
  console.log(tag, "gnosis", JSON.stringify(g));
  console.log(tag, "celo  ", JSON.stringify(c));
  check(`${tag}: same code on Celo`, c.code === g.code && c.code > 0);
  check(`${tag}: owners in the same order`, JSON.stringify(c.owners) === JSON.stringify(g.owners), c.owners.join(","));
  check(`${tag}: threshold ${want.threshold}`, c.threshold === want.threshold && g.threshold === want.threshold);
  check(`${tag}: Celo nonce ${want.celoNonce}`, c.nonce === want.celoNonce);
  check(`${tag}: singleton and fallback handler as on Gnosis`, c.singleton === g.singleton && c.fallback === g.fallback);
  check(`${tag}: no guard, no module`, /^0x0+$/.test(c.guard) && c.modules.length === 0);
}

const browser = await U.launch({ headed: process.argv.includes("--headed") });
try {
  const people = {};
  for (const email of [OWNER, A2, A3]) {
    const p = await U.person(browser, email);
    await U.login(p);
    await p.page.goto(`${U.FUND}/accounts`);
    await p.page.getByText("Your signing passkey").first().waitFor({ timeout: 90_000 });
    if ((await p.page.getByRole("button", { name: U.T.createSigningKey }).count()) > 0) await U.registerSigningKey(p);
    await p.save();
    people[email] = p;
  }
  const o = people[OWNER];

  // A
  const a = service("legacy-safe.mts", "Celo E2E A", "2", OWNER, A2);
  console.log("A: Safe", a.address);
  console.log("A: add third signer", JSON.stringify(await U.proposeAddOwner(o, a.safeId, { memberLabel: "Test Admin3" }), (k, v) => (k === "dialog" ? undefined : v)));
  check("A: second founder signs on Gnosis", !(await U.signPending(people[A2], a.safeId, 0)).error);
  await U.sleep(3000);
  await o.page.goto(`${U.FUND}/settings?tab=token`);
  await U.hydrated(o.page, "main button");
  const sw = o.page.getByRole("switch").last();
  if ((await sw.getAttribute("aria-checked")) !== "true") await sw.click();
  await U.stepUp(o, 4000);
  await U.sleep(2500);
  await U.shot(o, "A-celo-switch");
  // The older Safe has no seal: the panel asks to confirm the Gnosis address first.
  await U.openSafe(o, a.safeId, "?chain=celo");
  const first = o.page.locator('[data-testid="celo-confirm-gnosis-first"]');
  check("A: Celo panel asks to confirm the Gnosis address first", (await first.count()) === 1);
  check(
    "A: no Start while unconfirmed",
    (await o.page.locator("main").getByRole("button", { name: /^Start activation$/ }).count()) === 0,
  );
  await U.sleep(400);
  await o.page.screenshot({ path: "/tmp/lc3-seal-confirm-first.png", fullPage: true });
  await first.click();
  await o.page.waitForURL((u) => !u.search.includes("chain=celo"), { timeout: 30_000 });
  await U.hydrated(o.page, '[data-testid="confirm-address-open"]');
  await o.page.locator('[data-testid="confirm-address-open"]').click();
  const shown = (await o.page.locator('[data-testid="confirm-address-value"]').textContent({ timeout: 60_000 })).trim();
  check("A: the dialog shows the Safe's address read on chain", shown.toLowerCase() === a.address.toLowerCase(), shown);
  // Base UI checkbox: the visible control has the role (the id sits on a hidden input).
  const dialog = o.page.getByRole("dialog");
  await dialog.getByRole("checkbox").first().click();
  await dialog.locator('[data-testid="confirm-address-submit"]').click();
  await U.stepUp(o, 5000);
  await o.page.locator('[data-testid="address-unproven"]').waitFor({ state: "detached", timeout: 60_000 }).catch(() => {});
  await U.shot(o, "A-gnosis-confirmed");
  check("A: Gnosis address confirmed", (await o.page.locator('[data-testid="address-unproven"]').count()) === 0);
  await U.openSafe(o, a.safeId, "?chain=celo");
  await U.shot(o, "A-panel-ready");
  await o.page.locator("main").getByRole("button", { name: /^Start activation$/ }).click();
  await U.stepUp(o, 5000);
  await U.sleep(4000);
  for (const email of [OWNER, A2]) {
    const p = people[email];
    await U.openSafe(p, a.safeId, "?chain=celo");
    await p.page.locator("main").getByRole("button", { name: /^Approve$/ }).first().click();
    check(`A: ${email} approves`, !(await U.signInDialog(p)).error);
    await U.sleep(3000);
    await U.openSafe(p, a.safeId, "?chain=celo");
    await U.shot(p, `A-after-${email.split("@")[0]}`);
    await p.save();
  }
  check("A: page shows active", (await U.bodyText(people[A2])).includes("Active"));
  await compare("A", a.address, { threshold: 2, celoNonce: 1 });

  // B
  const bId = await U.createSafe(o, { name: "Celo E2E B", ownerEmails: [OWNER, A2, A3], threshold: 2 });
  await U.openSafe(o, bId, "?chain=celo");
  await o.page.locator("main").getByRole("button", { name: /^Activate on Celo$/ }).click();
  await U.stepUp(o, 5000);
  await o.page.getByText(/^Active$/).first().waitFor({ timeout: 240_000 }).catch(() => {});
  await U.openSafe(o, bId, "?chain=celo");
  await U.shot(o, "B-active");
  const bAddress = (await o.page.locator("main").getByText(/^0x[0-9a-fA-F]{40}$/).first().textContent()).trim();
  await compare("B", getAddress(bAddress), { threshold: 2, celoNonce: 0 });
  for (const p of Object.values(people)) await p.save();
} finally {
  await browser.close();
}
console.log(failures.length ? `FAILED: ${failures.join("; ")}` : "all checks passed");
process.exit(failures.length ? 1 : 0);
