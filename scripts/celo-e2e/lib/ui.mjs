// SPDX-License-Identifier: AGPL-3.0-or-later
// Chrome (playwright-core, the installed Chrome) with one context and one
// virtual WebAuthn authenticator per person, as scripts/safe-passkeys-bench.mjs
// and lc2's harness do. Requests to non-local hosts are aborted and logged.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DIR = process.env.E2E_DIR || "/tmp/lc3-e2e";
export const FUND = process.env.E2E_FUND_URL || "http://alpha.localhost:3000";
export const PASSWORD = process.env.E2E_STAFF_PASSWORD || "devpassword123";

export const T = {
  signIn: /^sign in$/i,
  reauthPassword: "#reauth-password",
  reauthConfirm: /^confirm$/i,
  createSigningKey: /create signing passkey/i,
  createPasskey: /^create passkey$/i,
  keyReady: "Signing passkey ready",
  close: /^close$/i,
  newAccount: /^new account$/i,
  safeKind: /several signatures/i,
  more: /more signatures/i,
  fewer: /fewer signatures/i,
  createSafe: /^create safe$/i,
  propose: /^propose$/i,
  proposedResult: /Proposed\. It runs once|Signed and executed|Proposed, but not signed|Proposed on/,
  addOwner: /^add owner$/i,
  teamMember: /^team member$/i,
  sign: /^sign$/i,
  signWithPasskey: /sign with passkey/i,
};

export async function launch({ headed = false } = {}) {
  return chromium.launch({
    channel: "chrome",
    headless: !headed,
    args: ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-pings", "--disable-domain-reliability"],
  });
}

// Each person's cookies and virtual passkeys are kept between runs under
// $E2E_DIR/people (throwaway keys of this run only; never in the repository).
const peopleDir = `${DIR}/people`;
export async function person(browser, email) {
  mkdirSync(peopleDir, { recursive: true });
  const stateFile = `${peopleDir}/${email}.state.json`;
  const credFile = `${peopleDir}/${email}.creds.json`;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1000 },
    storageState: existsSync(stateFile) ? stateFile : undefined,
  });
  await context.addCookies(
    ["alpha.localhost", "auth.localhost", "sign.localhost", "localhost"].map((domain) => ({ name: "locale", value: "en", domain, path: "/" })),
  );
  await context.route(
    (url) => !/^(localhost|127\.0\.0\.1|[a-z0-9.-]+\.localhost)$/.test(url.hostname) && /^(https?|wss?):$/.test(url.protocol),
    (route) => {
      appendFileSync(`${DIR}/egress.log`, `${new Date().toISOString()} browser REFUSED ${new URL(route.request().url()).host}\n`);
      return route.abort("blockedbyclient");
    },
  );
  // next dev's HMR socket can put the auth host's login page in a reload
  // loop (Turbopack "restart"); the rig never edits code while it runs.
  await context.routeWebSocket(/\/_next\/webpack-hmr/, () => {});
  // Every passkey ceremony the page asks for (WebAuthn get), with its challenge.
  const assertions = [];
  await context.exposeBinding("__e2eAssertion", (_src, challenge) => assertions.push(challenge));
  await context.addInitScript(() => {
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = (opts) => {
      const c = opts?.publicKey?.challenge;
      const bytes = c ? new Uint8Array(c instanceof ArrayBuffer ? c : c.buffer) : new Uint8Array();
      window.__e2eAssertion([...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""));
      return get(opts);
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  if (existsSync(credFile)) {
    // The counter only has to grow: a run that stopped before saving must not
    // make the next assertion look like a cloned authenticator (seconds since
    // 2023-11 grow between runs).
    for (const credential of JSON.parse(readFileSync(credFile, "utf8"))) {
      await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: { ...credential, signCount: Math.max((credential.signCount ?? 0) + 100, Math.floor(Date.now() / 1000) - 1_700_000_000) } });
    }
  }
  const p = { email, context, page, errors, cdp, authenticatorId, assertions };
  p.credentials = async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
  p.save = async () => {
    await context.storageState({ path: stateFile });
    writeFileSync(credFile, JSON.stringify(await p.credentials()), { mode: 0o600 });
  };
  return p;
}

export async function shot(p, name) {
  await sleep(400);
  const path = `/tmp/${process.env.E2E_SHOT_PREFIX || "lc3-e2e"}-${name}.png`;
  await p.page.screenshot({ path, fullPage: true });
  return path;
}

export async function login(p) {
  const { page } = p;
  for (let attempt = 0; attempt < 3; attempt++) {
    // The fund host hands an anonymous visitor to the auth host (an aborted
    // first navigation is part of that).
    await page.goto(`${FUND}/accounts`).catch(() => {});
    await page.waitForURL((u) => u.hostname !== "alpha.localhost" || !/login/.test(u.pathname), { timeout: 30_000 }).catch(() => {});
    await sleep(1500);
    if (new URL(page.url()).hostname === "alpha.localhost") return;
    const email = page.locator("input[name=email], #email").first();
    await email.waitFor({ timeout: 90_000 });
    await hydrated(page, "input[name=password], #password");
    await hydrated(page, "form button[type=submit]");
    await sleep(1000);
    await email.fill(p.email);
    await page.locator("input[name=password], #password").first().fill(PASSWORD);
    if ((await email.inputValue()) !== p.email) continue;
    await page.getByRole("button", { name: T.signIn }).click();
    try {
      await page.waitForURL((u) => u.hostname === "alpha.localhost" && !u.pathname.includes("login"), { timeout: 90_000 });
      return;
    } catch {
      // A click before React attached submits the bare form: try again.
    }
  }
  throw new Error(`login of ${p.email} failed`);
}

/** Waits until React has attached to the element (a click before that submits the bare HTML form). */
export async function hydrated(page, selector) {
  await page.waitForFunction(
    (sel) => {
      return [...document.querySelectorAll(sel)].some((el) => Object.keys(el).some((k) => k.startsWith("__react")));
    },
    selector,
    { timeout: 90_000 },
  );
}

/** Answers the step-up dialog if it opens within `waitMs`. */
export async function stepUp(p, waitMs = 5_000) {
  const pw = p.page.locator(T.reauthPassword);
  try {
    await pw.waitFor({ state: "visible", timeout: waitMs });
  } catch {
    return false;
  }
  await pw.fill(PASSWORD);
  await p.page.getByRole("button", { name: T.reauthConfirm }).click();
  await pw.waitFor({ state: "hidden", timeout: 30_000 });
  return true;
}

export async function registerSigningKey(p) {
  const { page } = p;
  await page.goto(`${FUND}/accounts`);
  await hydrated(page, "main button");
  await page.getByRole("button", { name: T.createSigningKey }).first().click();
  await page.getByRole("button", { name: T.createPasskey }).click();
  await stepUp(p, 8_000);
  const done = page.getByText(T.keyReady);
  const err = page.locator("[role=dialog] [role=alert]").filter({ hasNotText: T.keyReady });
  await Promise.race([done.waitFor({ timeout: 180_000 }), err.first().waitFor({ timeout: 180_000 })]);
  if (!(await done.count())) throw new Error(`key registration refused: ${(await err.first().textContent())?.trim()}`);
  await page.getByRole("button", { name: T.close }).last().click();
}

export async function setStepper(scope, outputSel, want) {
  for (let i = 0; i < 10; i++) {
    const v = Number((await scope.locator(outputSel).first().textContent())?.trim());
    if (v === want) return;
    await scope.getByRole("button", { name: v < want ? T.more : T.fewer }).first().click();
  }
  throw new Error(`could not set ${outputSel} to ${want}`);
}

export async function createSafe(p, { name, ownerEmails, threshold }) {
  const { page } = p;
  await page.goto(`${FUND}/accounts`);
  await hydrated(page, "main button");
  await page.getByRole("button", { name: T.newAccount }).click();
  const kind = page.getByRole("radio", { name: T.safeKind });
  if (await kind.count()) await kind.click();
  await page.fill("#safe-name", name);
  const dialog = page.locator("[role=dialog]");
  for (const email of ownerEmails) {
    const row = dialog.locator("label, li, div").filter({ hasText: email }).filter({ has: page.getByRole("checkbox") }).last();
    const box = row.getByRole("checkbox").first();
    for (let i = 0; i < 3 && (await box.getAttribute("aria-checked")) !== "true"; i++) {
      await box.click();
      await sleep(300);
    }
    if ((await box.getAttribute("aria-checked")) !== "true") throw new Error(`could not tick ${email}`);
  }
  await setStepper(dialog, "#safe-threshold", threshold);
  const review = dialog.getByRole("button", { name: /^review$/i });
  if (await review.count()) await review.click();
  await dialog.getByRole("button", { name: T.createSafe }).click();
  await stepUp(p, 5_000);
  await page.waitForURL(/\/accounts\/safes\/[^/?]+/, { timeout: 240_000 });
  const id = page.url().match(/\/accounts\/safes\/([^/?#]+)/)[1];
  await page.getByText(/^Active$/).first().waitFor({ timeout: 240_000 });
  return id;
}

export async function openSafe(p, id, query = "") {
  await p.page.goto(`${FUND}/accounts/safes/${id}${query}`);
  await p.page.locator("h1").first().waitFor({ timeout: 90_000 });
  // A panel may have no button of its own (blocked): any link will do.
  await hydrated(p.page, "main button, main a");
  await p.page.waitForLoadState("networkidle").catch(() => {});
}

/**
 * Clicks Propose in the open dialog and answers step-up. The app then either
 * shows a result text or opens the signing dialog (propose-and-sign); in that
 * case the proposer signs with the passkey. Returns what was seen.
 */
export async function submitProposal(p, { sign = true } = {}) {
  const { page } = p;
  const dialog = page.locator("[role=dialog]").last();
  await dialog.getByRole("button", { name: T.propose }).click();
  await stepUp(p, 5_000);
  const result = page.getByText(T.proposedResult).first();
  const signBtn = page.getByRole("button", { name: T.signWithPasskey });
  const err = dialog.locator("[role=alert]");
  await Promise.race([
    result.waitFor({ timeout: 180_000 }),
    signBtn.first().waitFor({ timeout: 180_000 }),
    err.first().waitFor({ timeout: 180_000 }),
  ]).catch(() => {});
  if (sign && (await signBtn.count())) {
    const r = await signInDialog(p);
    return { signed: !r.error, error: r.error ?? null };
  }
  const text = (await result.count()) ? (await result.textContent()).trim() : null;
  const error = text ? null : ((await err.count()) ? (await err.first().textContent())?.trim() : "no result shown");
  return { text, error, dialog };
}

export async function proposeAddOwner(p, safeId, { memberLabel, threshold }) {
  const { page } = p;
  await openSafe(p, safeId, "?tab=signers");
  await page.getByRole("button", { name: T.addOwner }).click();
  await sleep(1000);
  const dialog = page.locator("[role=dialog]").last();
  await dialog.getByRole("radio", { name: T.teamMember }).click().catch(() => {});
  const sel = dialog.locator("select").first();
  const options = await sel.locator("option").evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent })));
  const hit = options.find((o) => o.v && o.t.includes(memberLabel));
  if (!hit) throw new Error(`member ${memberLabel} not offered: ${JSON.stringify(options)}`);
  await sel.selectOption(hit.v);
  if (threshold) await setStepper(dialog, `#add-owner-threshold-${safeId}`, threshold);
  return submitProposal(p);
}

/** Waits for the open signing dialog's passkey button, clicks it, waits until it closes or alerts. */
export async function signInDialog(p) {
  const { page } = p;
  const dialog = page.locator("[role=dialog]").last();
  const confirm = dialog.getByRole("button", { name: T.signWithPasskey });
  await confirm.waitFor({ timeout: 30_000 });
  await confirm.click();
  await stepUp(p, 3_000);
  const end = Date.now() + 180_000;
  while (Date.now() < end) {
    if (!(await dialog.isVisible().catch(() => false))) return { ok: true };
    // The "Gnosis only" notice is an alert too, not an error.
    const alert = dialog.locator('[role=alert]:not([data-testid="sign-gnosis-only"])');
    if (await alert.count()) {
      const t = (await alert.first().textContent())?.trim();
      if (t) return { error: t };
    }
    await sleep(500);
  }
  return { error: "timeout" };
}

export const bodyText = async (p) => (await p.page.locator("main").innerText().catch(() => "")).replace(/\s+/g, " ");

/** Signs the pending transaction with `#nonce` (the innermost card showing it and a Sign button). */
export async function signPending(p, safeId, nonce, query = "") {
  const { page } = p;
  await openSafe(p, safeId, query);
  const card = page
    .locator("#pending")
    .locator("li, article, div")
    .filter({ hasText: new RegExp(`#${nonce}(?!\\d)`) })
    .filter({ has: page.getByRole("button", { name: T.sign }) })
    .last();
  if (!(await card.count())) return { error: `no pending #${nonce} with a Sign button` };
  await card.getByRole("button", { name: T.sign }).first().click();
  return signInDialog(p);
}

/** "Replace" on the signer row of `ownerEmail` with the team member `memberLabel`; proposes and signs. */
export async function proposeReplaceOwner(p, safeId, ownerEmail, memberLabel) {
  const { page } = p;
  await openSafe(p, safeId, "?tab=signers");
  const row = page.locator("li, div").filter({ hasText: ownerEmail }).filter({ has: page.getByRole("button", { name: /^Replace$/ }) }).last();
  await row.getByRole("button", { name: /^Replace$/ }).click();
  await sleep(1000);
  const dialog = page.locator("[role=dialog]").last();
  const sel = dialog.locator("select").first();
  const options = await sel.locator("option").evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent })));
  const hit = options.find((o) => o.v && o.t.includes(memberLabel));
  if (!hit) throw new Error(`member ${memberLabel} not offered: ${JSON.stringify(options)}`);
  await sel.selectOption(hit.v);
  await dialog.getByRole("button", { name: /^Propose replacement$/ }).click();
  await stepUp(p, 5_000);
  const signBtn = page.getByRole("button", { name: T.signWithPasskey });
  await signBtn.first().waitFor({ timeout: 120_000 });
  return signInDialog(p);
}

/** Replaces this person's signing passkey ("Replace (lost device)"). */
export async function replaceSigningKey(p) {
  const { page } = p;
  await page.goto(`${FUND}/accounts`);
  await hydrated(page, "main button");
  await page.getByRole("button", { name: /replace \(lost device\)/i }).first().click();
  await page.getByRole("button", { name: /^create a new passkey$/i }).click();
  await stepUp(p, 8_000);
  const done = page.getByText(T.keyReady);
  const err = page.locator("[role=dialog] [role=alert]").filter({ hasNotText: T.keyReady });
  await Promise.race([done.waitFor({ timeout: 180_000 }), err.first().waitFor({ timeout: 180_000 })]);
  if (!(await done.count())) throw new Error(`key replacement refused: ${(await err.first().textContent())?.trim()}`);
  await page.getByRole("button", { name: T.close }).last().click();
}

/**
 * Signs in the signing dialog that is open on top (the pair dialog may stay
 * open under it): clicks "Sign with passkey", answers step-up, waits until
 * that button is gone. Returns { error } with the dialog's alert text if one shows.
 */
export async function signTopDialog(p, timeout = 180_000) {
  const { page } = p;
  const btn = page.getByRole("button", { name: T.signWithPasskey });
  await btn.first().waitFor({ timeout: 60_000 });
  const dialog = page.locator("[role=dialog]").filter({ has: btn }).last();
  await btn.first().click();
  await stepUp(p, 3_000);
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if ((await btn.count()) === 0) return { ok: true };
    const alert = dialog.locator('[role=alert]:not([data-testid="sign-gnosis-only"])').filter({ hasNotText: /^$/ });
    if (await alert.count()) {
      const t = (await alert.first().textContent())?.trim();
      if (t && !/Proposed\./.test(t)) return { error: t };
    }
    await sleep(500);
  }
  return { error: "timeout" };
}

/** Clicks "Approve on <chain>" (pair-approve-<chainId>) and signs it. */
export async function approvePairSide(p, chainId) {
  const b = p.page.locator(`[data-testid="pair-approve-${chainId}"]`).last();
  await b.waitFor({ timeout: 60_000 });
  await b.click();
  return signTopDialog(p);
}
