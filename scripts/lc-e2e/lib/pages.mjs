// SPDX-License-Identifier: AGPL-3.0-or-later
// Page objects: every visible text, role and id the flows rely on lives in
// this file, so a UI change means an edit here only. Texts are the English
// messages (messages/en.json); people browse with the `locale=en` cookie.

import { log, sleep } from "./proc.mjs";

const T = {
  // login (app/(auth-host)/login)
  signIn: /^sign in$/i,
  // step-up (components/reauth-dialog.tsx)
  reauthPassword: "#reauth-password",
  reauthConfirm: /^confirm$/i,
  // signing key card (app/(fund)/accounts/safes/signing-key-card.tsx, signing-passkey-dialog.tsx)
  signingCard: "Your signing passkey",
  createSigningKey: /create signing passkey/i,
  createPasskey: /^create passkey$/i,
  replaceKey: /replace \(lost device\)/i,
  replaceConfirm: /^create a new passkey$/i,
  keyReady: "Signing passkey ready",
  keyRegistered: /^Registered /,
  keyNotDeployed: /Owner contract not deployed yet/,
  shortAddress: /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/,
  close: /^close$/i,
  // create (create-account-dialog.tsx, safe-create-form.tsx, threshold-stepper.tsx)
  newAccount: /^new account$/i,
  safeKind: /several signatures/i,
  safeName: "#safe-name",
  threshold: "#safe-threshold",
  more: /more signatures/i,
  fewer: /fewer signatures/i,
  createSafe: /^create safe$/i,
  active: /^Active$/,
  fullAddress: /^0x[0-9a-fA-F]{40}$/,
  // proposals (transfer-dialog.tsx, owners-card.tsx, proposal-result.tsx)
  proposeTransfer: /^propose transfer$/i,
  propose: /^propose$/i,
  proposedResult: /Proposed\. It runs once|Signed and executed|Proposed, but not signed/,
  addOwner: /^add owner$/i,
  externalAddress: /external address/i,
  teamMember: /^team member$/i,
  // pending (pending-tx-card.tsx)
  sign: /^sign$/i,
  signWithPasskey: /sign with passkey/i,
  // migration banner (migration-banner.tsx)
  moveToPasskeys: "Move to passkeys",
  proposeSwap: /propose swap/i,
  // convert (convert dialog, conversions-card.tsx)
  convert: /^convert$/i,
  getQuote: /get a quote/i,
};

export const TEXTS = T;

const nonceRe = (n) => new RegExp(`#${n}(?!\\d)`);

/** The UI of one person; `urls.fund(path)` / `urls.auth(path)` build URLs. */
export class Ui {
  /** The last page-object action started, for failure reports. */
  static last = "";

  constructor(person, urls, password) {
    this.p = person;
    this.page = person.page;
    this.urls = urls;
    this.password = password;
    this.stepUps = 0;
  }

  async login() {
    Ui.last = `${this.p.email}: login`;
    const { page } = this;
    await page.goto(this.urls.auth(`/login?return_to=${encodeURIComponent(this.urls.fund("/accounts"))}`));
    await page.fill("#email", this.p.email);
    await page.fill("#password", this.password);
    await page.getByRole("button", { name: T.signIn }).click();
    const seen = [];
    const onNav = (f) => f === page.mainFrame() && seen.push(f.url());
    const onFail = (r) => seen.push(`failed ${r.url()} ${r.failure()?.errorText}`);
    page.on("framenavigated", onNav);
    page.on("requestfailed", onFail);
    try {
      await page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 60_000 });
    } catch (e) {
      const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
      throw new Error(`login of ${this.p.email} did not leave /login (at ${page.url()}, went through ${seen.join(" → ")}; page: ${body}): ${String(e.message).split("\n")[0]}`);
    } finally {
      page.off("framenavigated", onNav);
      page.off("requestfailed", onFail);
    }
    await this.accounts();
    log("signed in", this.p.email);
  }

  async accounts() {
    Ui.last = `${this.p.email}: accounts`;
    await this.page.goto(this.urls.fund("/accounts"));
    await this.page.getByText(T.signingCard).first().waitFor({ timeout: 60_000 });
  }

  /** Answers the step-up dialog if it opens within `waitMs`; true if it did. */
  async answerStepUp(waitMs = 5_000) {
    const pw = this.page.locator(T.reauthPassword);
    try {
      await pw.waitFor({ state: "visible", timeout: waitMs });
    } catch {
      return false;
    }
    await pw.fill(this.password);
    await this.page.getByRole("button", { name: T.reauthConfirm }).click();
    await pw.waitFor({ state: "hidden", timeout: 30_000 });
    this.stepUps++;
    return true;
  }

  /** Opens a fund page; returns the HTTP status and whether an error page shows. */
  async visit(path) {
    Ui.last = `${this.p.email}: visit ${path}`;
    const res = await this.page.goto(this.urls.fund(path));
    await this.page.waitForLoadState("networkidle").catch(() => {});
    const text = (await this.page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
    const broken = /application error|something went wrong|internal server error/i.test(text);
    return { status: res?.status() ?? 0, broken, text: text.slice(0, 200) };
  }

  /** Whether the browser holds a recent-auth proof cookie (for any host). */
  async hasStepUpProof() {
    return (await this.p.context.cookies()).some((c) => /la-caisse\.reauth$/.test(c.name));
  }

  /** Drops the recent-auth proof cookie so the next sensitive action has to ask again. */
  async forgetStepUp() {
    const cookies = await this.p.context.cookies();
    const keep = cookies.filter((c) => !/la-caisse\.reauth$/.test(c.name));
    if (process.env.LC_E2E_DEBUG) console.log("cookies", cookies.map((c) => `${c.name}@${c.domain}`).join(" "), "dropped", cookies.length - keep.length);
    await this.p.context.clearCookies();
    await this.p.context.addCookies(keep);
  }

  async hasSigningKey() {
    Ui.last = `${this.p.email}: hasSigningKey`;
    await this.accounts();
    return (await this.page.getByText(T.keyRegistered).count()) > 0;
  }

  /** Create (or with `replace`, replace) the signing passkey; returns the short address shown. */
  async registerSigningKey({ replace = false } = {}) {
    Ui.last = `${this.p.email}: registerSigningKey`;
    const { page } = this;
    await this.accounts();
    await page.getByRole("button", { name: replace ? T.replaceKey : T.createSigningKey }).first().click();
    await page.getByRole("button", { name: replace ? T.replaceConfirm : T.createPasskey }).click();
    const stepped = await this.answerStepUp(8_000);
    const done = page.getByText(T.keyReady);
    const err = page.locator("[role=dialog] [role=alert]").filter({ hasNotText: T.keyReady });
    await Promise.race([done.waitFor({ timeout: 180_000 }), err.first().waitFor({ timeout: 180_000 })]);
    if (!(await done.count())) throw new Error(`key ${replace ? "replacement" : "registration"} refused: ${(await err.first().textContent())?.trim()}`);
    const addr = await page.locator("[role=dialog]").getByText(T.shortAddress).first().textContent();
    const notDeployed = (await page.getByText(T.keyNotDeployed).count()) > 0;
    await page.getByRole("button", { name: T.close }).last().click();
    return { address: addr, deployed: !notDeployed, stepped };
  }

  /** Create a Safe with the team members whose emails are given; returns { id, address }. */
  async createSafe({ name, ownerEmails, threshold }) {
    Ui.last = `${this.p.email}: createSafe`;
    const { page } = this;
    await this.accounts();
    await page.getByRole("button", { name: T.newAccount }).click();
    const kind = page.getByRole("radio", { name: T.safeKind });
    if (await kind.count()) await kind.click();
    await page.fill(T.safeName, name);
    const dialog = page.locator("[role=dialog]");
    for (const email of ownerEmails) {
      const box = dialog.getByRole("checkbox", { name: new RegExp(email.replace(/[.]/g, "\\.")) });
      if ((await box.getAttribute("aria-checked")) !== "true") await box.click();
    }
    await this.setStepper(dialog, T.threshold, threshold);
    await dialog.getByRole("button", { name: T.createSafe }).click();
    const stepped = await this.answerStepUp(5_000);
    await page.waitForURL(/\/accounts\/safes\/[^/?]+/, { timeout: 240_000 });
    const id = page.url().match(/\/accounts\/safes\/([^/?#]+)/)[1];
    await page.getByText(T.active).first().waitFor({ timeout: 240_000 });
    const address = (await page.locator("header").getByText(T.fullAddress).first().textContent()).trim();
    return { id, address, stepped };
  }

  async setStepper(scope, outputSel, want) {
    for (let i = 0; i < 10; i++) {
      const v = Number((await scope.locator(outputSel).first().textContent())?.trim());
      if (v === want) return;
      await scope.getByRole("button", { name: v < want ? T.more : T.fewer }).first().click();
    }
    throw new Error(`could not set ${outputSel} to ${want}`);
  }

  async openSafe(id, tab) {
    Ui.last = `${this.p.email}: openSafe`;
    await this.page.goto(this.urls.fund(`/accounts/safes/${id}${tab ? `?tab=${tab}` : ""}`));
    await this.page.locator("h1").first().waitFor();
  }

  /** Propose a transfer; `token` is the option text prefix (symbol) or null for the only token. */
  async proposeTransfer(safeId, { to, amount, token }) {
    Ui.last = `${this.p.email}: proposeTransfer`;
    const { page } = this;
    await this.openSafe(safeId);
    await page.getByRole("button", { name: T.proposeTransfer }).click();
    const tokenSel = page.locator(`#safe-transfer-token-${safeId}`);
    if (token && (await tokenSel.count())) {
      const options = await tokenSel.locator("option").evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent })));
      const hit = options.find((o) => (token === "native" ? o.v === "native" : o.t.trim().startsWith(`${token} `)));
      if (!hit) throw new Error(`no token option ${token}: ${JSON.stringify(options)}`);
      await tokenSel.selectOption(hit.v);
    }
    await page.fill(`#safe-transfer-to-${safeId}`, to);
    await page.fill(`#safe-transfer-amount-${safeId}`, String(amount));
    return this.submitProposal();
  }

  /** Clicks Propose in the open dialog, answers step-up, waits for the result text. */
  async submitProposal() {
    Ui.last = `${this.p.email}: submitProposal`;
    const { page } = this;
    const dialog = page.locator("[role=dialog]").last();
    await dialog.getByRole("button", { name: T.propose }).click();
    const stepped = await this.answerStepUp(5_000);
    const result = page.getByText(T.proposedResult).first();
    const err = dialog.locator("[role=alert]");
    await Promise.race([result.waitFor({ timeout: 180_000 }), err.first().waitFor({ timeout: 180_000 })]);
    const text = (await result.count()) ? (await result.textContent()).trim() : null;
    const error = text ? null : (await err.first().textContent())?.trim();
    await page.getByRole("button", { name: T.close }).last().click().catch(() => {});
    if (error) throw new Error(`proposal refused: ${error}`);
    return { text, stepped };
  }

  async proposeAddOwner(safeId, { external, memberLabel, threshold }) {
    Ui.last = `${this.p.email}: proposeAddOwner`;
    const { page } = this;
    await this.openSafe(safeId, "signers");
    await page.getByRole("button", { name: T.addOwner }).click();
    const dialog = page.locator("[role=dialog]").last();
    if (external) {
      await dialog.getByRole("radio", { name: T.externalAddress }).click();
      await page.fill(`#add-owner-address-${safeId}`, external.address);
      await page.fill(`#add-owner-label-${safeId}`, external.label);
    } else {
      await dialog.getByRole("radio", { name: T.teamMember }).click().catch(() => {});
      const sel = page.locator(`#add-owner-member-${safeId}`);
      const options = await sel.locator("option").evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent })));
      const hit = options.find((o) => o.v && o.t.includes(memberLabel));
      if (!hit) throw new Error(`member ${memberLabel} not offered: ${JSON.stringify(options)}`);
      await sel.selectOption(hit.v);
    }
    if (threshold) await this.setStepper(dialog, `#add-owner-threshold-${safeId}`, threshold);
    return this.submitProposal();
  }

  /** The swap button of the "Move to passkeys" banner for the row naming `who`. */
  async proposeSwapFromBanner(safeId, who) {
    Ui.last = `${this.p.email}: proposeSwapFromBanner`;
    const { page } = this;
    await this.openSafe(safeId, "signers");
    await page.getByText(T.moveToPasskeys).first().waitFor({ timeout: 30_000 });
    const row = page.locator("li", { hasText: who }).filter({ has: page.getByRole("button", { name: T.proposeSwap }) }).last();
    await row.getByRole("button", { name: T.proposeSwap }).click();
    const stepped = await this.answerStepUp(5_000);
    await sleep(3_000);
    await page.waitForLoadState("networkidle");
    return { stepped };
  }

  /** The innermost card in the pending list that shows `#nonce` and a Sign button. */
  pendingCard(nonce) {
    const { page } = this;
    return page
      .locator("#pending")
      .locator("li, article, div")
      .filter({ hasText: nonceRe(nonce) })
      .filter({ has: page.getByRole("button", { name: T.sign }) })
      .last();
  }

  async pendingNonces(safeId) {
    Ui.last = `${this.p.email}: pendingNonces`;
    await this.openSafe(safeId);
    await this.page.waitForLoadState("networkidle");
    if (!(await this.page.locator("#pending").count())) return [];
    const text = await this.page.locator("#pending").innerText();
    return [...new Set([...text.matchAll(/#(\d+)/g)].map((m) => Number(m[1])))];
  }

  /**
   * Sign the pending transaction with this nonce. Returns { error } with the
   * alert text when the app refuses, else { ok: true }.
   */
  async signPending(safeId, nonce) {
    Ui.last = `${this.p.email}: signPending`;
    const { page } = this;
    await this.openSafe(safeId);
    const card = this.pendingCard(nonce);
    if (!(await card.count())) return { error: `no pending #${nonce} with a Sign button` };
    await card.getByRole("button", { name: T.sign }).first().click();
    const dialog = page.locator("[role=dialog]").last();
    const confirm = dialog.getByRole("button", { name: T.signWithPasskey });
    await confirm.waitFor({ timeout: 15_000 });
    await confirm.click();
    const stepped = await this.answerStepUp(3_000);
    // Done when the dialog closes; a refusal shows an alert in it or in the card.
    const end = Date.now() + 120_000;
    while (Date.now() < end) {
      if (!(await dialog.isVisible().catch(() => false))) break;
      const alert = dialog.locator("[role=alert]");
      if (await alert.count()) {
        const t = (await alert.first().textContent())?.trim();
        if (t) {
          await page.keyboard.press("Escape").catch(() => {});
          return { error: t, stepped };
        }
      }
      await sleep(500);
    }
    await page.waitForLoadState("networkidle");
    const cardAlert = this.pendingCard(nonce).locator("[role=alert]");
    if (await cardAlert.count()) {
      const t = (await cardAlert.first().textContent())?.trim();
      if (t) return { error: t, stepped };
    }
    return { ok: true, stepped };
  }

  /** Text of any alert shown on the pending card (e.g. a blocked transaction). */
  async pendingCardText(safeId, nonce) {
    Ui.last = `${this.p.email}: pendingCardText`;
    await this.openSafe(safeId);
    const card = this.page.locator("#pending").locator("li, article, div").filter({ hasText: nonceRe(nonce) }).last();
    return (await card.count()) ? (await card.innerText()).replace(/\s+/g, " ") : null;
  }

  /** Opens the Convert dialog and asks for a quote; returns what the dialog shows. */
  async convertQuote(safeId, { amount }) {
    Ui.last = `${this.p.email}: convertQuote`;
    const { page } = this;
    await this.openSafe(safeId);
    const btn = page.getByRole("button", { name: T.convert });
    if (!(await btn.count())) return { offered: false };
    await btn.click();
    const dialog = page.locator("[role=dialog]").last();
    await page.fill(`#safe-convert-amount-${safeId}`, String(amount));
    await dialog.getByRole("button", { name: T.getQuote }).click();
    await this.answerStepUp(3_000);
    const quote = dialog.getByText(/^Minimum/);
    const alert = dialog.locator("[role=alert]");
    await Promise.race([quote.first().waitFor({ timeout: 60_000 }), alert.first().waitFor({ timeout: 60_000 })]).catch(() => {});
    const out = {
      offered: true,
      quoted: (await quote.count()) > 0,
      error: (await alert.count()) ? (await alert.first().textContent())?.trim() : null,
      proposeEnabled: await dialog.getByRole("button", { name: T.propose }).isEnabled().catch(() => false),
    };
    await page.keyboard.press("Escape").catch(() => {});
    return out;
  }
}
