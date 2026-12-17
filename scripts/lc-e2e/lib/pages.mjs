// SPDX-License-Identifier: AGPL-3.0-or-later
// Page objects: every visible text, role, id and test id the flows rely on
// lives in this file, so a UI change means an edit here only. Texts are the
// English messages (messages/en.json); people browse with `locale=en`.
//
// The same objects drive the old code (mode upgrade / old-smoke, origin/main
// e41b53c) and the new one: where the UI differs (create review step, the
// signing dialog), each step is optional and detected on the page.

import { readFileSync } from "node:fs";
import { log, sleep } from "./proc.mjs";

// Texts that another change may reword are looked up by message key in this
// checkout's messages/en.json, never copied here.
const LOCALES = ["en", "fr", "es", "nl"];
const BOOKS = Object.fromEntries(
  LOCALES.map((l) => [l, JSON.parse(readFileSync(new URL(`../../../messages/${l}.json`, import.meta.url), "utf8"))]),
);

/** The message at `key` (dot path) in `locale` (English by default), as stored (ICU). */
export function msg(key, locale = "en") {
  const v = key.split(".").reduce((o, k) => o?.[k], BOOKS[locale]);
  if (typeof v !== "string") throw new Error(`no message ${key} in messages/${locale}.json`);
  return v;
}

/** Does `text` match the message at `key` in any locale (mails go out in the recipient's language)? */
export function matchesAnyLocale(key, text) {
  return LOCALES.some((l) => msgRe(key, { locale: l }).test(text));
}

/**
 * A regex for the message at `key`: ICU placeholders (plurals included) match
 * anything, quoted braces ('{Wallet}') are literal. `exact` anchors it.
 */
export function msgRe(key, { exact = false, locale = "en" } = {}) {
  const src = msg(key, locale).replace(/''/g, "'");
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let out = "";
  let i = 0;
  while (i < src.length) {
    if (src[i] === "'" && src[i + 1] === "{") {
      const end = src.indexOf("}'", i);
      out += esc(src.slice(i + 1, end + 1));
      i = end + 2;
    } else if (src[i] === "{") {
      let depth = 0;
      let j = i;
      for (; j < src.length; j++) {
        if (src[j] === "{") depth++;
        else if (src[j] === "}" && --depth === 0) break;
      }
      out += "[\\s\\S]*?";
      i = j + 1;
    } else {
      out += esc(src[i]).replace(/\s+/g, "\\s+");
      i++;
    }
  }
  return new RegExp(exact ? `^\\s*${out}\\s*$` : out);
}

const T = {
  // login (app/(auth-host)/login)
  signIn: /^sign in$/i,
  // step-up (components/reauth-dialog.tsx)
  reauthPassword: "#reauth-password",
  reauthConfirm: /^confirm$/i,
  proofCookie: /la-caisse\.reauth$/,
  // signing key card (signing-key-card.tsx, signing-passkey-dialog.tsx)
  signingCard: "Your signing passkey",
  createSigningKey: /create signing passkey/i,
  createPasskey: /^create passkey$/i,
  replaceKey: /replace \(lost device\)/i,
  replaceConfirm: /^create a new passkey$/i,
  replaceChecking: /Checking your Safes/i,
  replaceQuorumAck: "#replace-quorum-confirm",
  keyReady: "Signing passkey ready",
  keyRegistered: /^Registered /,
  keyNotDeployed: /Owner contract not deployed yet/,
  anyAddress: /0x[0-9a-fA-F]{40}|0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}/,
  close: /^close$/i,
  // create (create-account-dialog.tsx, safe-create-form.tsx, holder-fields.tsx, create-review.tsx)
  newAccount: /^new account$/i,
  safeKind: /several signatures/i,
  safeName: "#safe-name",
  threshold: "#safe-threshold",
  more: /more signatures/i,
  fewer: /fewer signatures/i,
  addExternal: /add an external owner/i,
  externalAddress: (n) => `External owner ${n} address`,
  externalName: (n) => `External owner ${n} name`,
  holderSelect: "Who holds this wallet?",
  holderOther: "Someone else (type a name)",
  holderName: "Holder's name",
  holderAck: /I checked this address with/,
  review: /^review$/i,
  reviewHeading: /^Check “/,
  createSafe: /^create safe$/i,
  active: /^Active$/,
  fullAddress: /^0x[0-9a-fA-F]{40}$/,
  // proposals (transfer-dialog.tsx, owners-card.tsx, new-owner-fields.tsx, proposal-result.tsx)
  proposeTransfer: /^propose transfer$/i,
  propose: /^propose$/i,
  proposedResult: /Proposed\. It runs once|Signed and executed|Proposed, but not signed/,
  addOwner: /^add owner$/i,
  modeExternal: /external address/i,
  modeMember: /^team member$/i,
  ownerAddress: /^Address$/,
  ownerLabel: /^Name$/,
  // signing dialog (components/safe-signing/sign-tx-dialog.tsx, tx-facts.tsx)
  signOpen: '[data-testid="sign-open"]',
  signConfirm: '[data-testid="sign-confirm"]',
  signBlocked: '[data-testid="sign-blocked"]',
  txFacts: '[data-testid="tx-facts"]',
  signTitle: /^Sign transaction/,
  hashLabel: "Safe transaction hash",
  sign: /^sign$/i,
  signWithPasskey: /sign with passkey/i,
  // pending card (pending-tx-card.tsx)
  txMismatch: '[data-testid="tx-mismatch"]',
  reject: /^reject$/i,
  rejectionCard: /^\s*Rejection/,
  proposeRejection: /^propose rejection$/i,
  withdraw: /^withdraw$/i,
  withdrawConfirm: /^withdraw proposal$/i,
  withdrawMirrored: /has external owners/i,
  refresh: /^refresh$/i,
  // migration banner (migration-banner.tsx)
  moveToPasskeys: "Move to passkeys",
  proposeSwap: /propose swap/i,
  deployMine: /deploy my owner contract/i,
  // convert (convert-dialog.tsx, conversions-card.tsx)
  convert: /^convert$/i,
  getQuote: /get a quote/i,
  belowFloor: /would be refused/i,
  nextStep: /propose next step/i,
  // address proof (page.tsx, safe-address.tsx, confirm-address-dialog.tsx)
  addressDiffers: '[data-testid="address-differs"]',
  addressUnproven: '[data-testid="address-unproven"]',
  confirmAddressOpen: '[data-testid="confirm-address-open"]',
  confirmAddressValue: '[data-testid="confirm-address-value"]',
  confirmAddressCheck: "#confirm-address-check",
  confirmAddressSubmit: '[data-testid="confirm-address-submit"]',
  depositCheck: '[data-testid="deposit-check"]',
  copyLabel: () => msg("common.copy.label"),
  // signing host (app/(sign-host)/signing/**) and the fund pages' links to it (signing-host.tsx)
  signOnHost: '[data-testid="sign-on-host"]',
  signOnHostLink: '[data-testid="sign-on-host-link"]',
  keyOnHost: '[data-testid="key-on-host"]',
  moveKeyNote: '[data-testid="move-key-note"]',
  keyTabHint: '[data-testid="key-tab-hint"]',
  signingReady: '[data-testid="signing-ready"]',
  signingSigned: '[data-testid="signing-signed"]',
  signingExecuted: '[data-testid="signing-executed"]',
  signingProblem: '[data-testid^="signing-problem-"]',
  signingBack: 'a[data-testid="signing-back"]',
  ownerCompareHint: '[data-testid="owner-compare-hint"]',
  unknownToken: '[data-testid="unknown-token"]',
  signedInAs: '[data-testid="signed-in-as"]',
  signOutLink: 'a[data-testid="sign-out"]',
  olderKey: '[data-testid="older-key"]',
  keyModeMove: 'input[data-testid="key-mode-move"]',
  keyModeLost: 'input[data-testid="key-mode-lost"]',
  keyMoveQuorum: '[data-testid="key-move-quorum"]',
  signingHostLine: '[data-testid="signing-host-line"]',
  stateHeading: "h1#signing-state-heading",
  keyStart: '[data-testid="key-start"]',
  keyDone: '[data-testid="key-done"]',
  keyQuorum: '[data-testid="key-quorum"]',
  keyQuorumCheck: "input#replace-quorum-confirm",
  keyPage: '[data-testid^="key-page-"]',
  keyNotFound: '[data-testid="key-not-found"]',
  keyDeployFailed: '[data-testid="key-deploy-failed"]',
  keyError: '[data-testid="key-error"]',
  // team (app/(fund)/team)
  invite: /invite co-administrator/i,
  inviteEmail: "#invite-email",
  inviteRole: "#invite-role",
  sendInvite: /^send invitation$/i,
  roleSelect: "Role",
};

export const TEXTS = T;

const nonceRe = (n) => new RegExp(`#${n}(?!\\d)`);
const flat = (s) => (s ?? "").replace(/\s+/g, " ").trim();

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
    /** Facts read in the signing dialog by the last signature (see readSignDialog). */
    this.lastSign = null;
    /** The signing host while it is on (set by run.mjs per phase): keys and signatures go there. */
    this.signHost = null;
  }

  act(what) {
    Ui.last = `${this.p.email}: ${what}`;
  }

  async login() {
    this.act("login");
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
      const body = flat(await page.locator("body").innerText().catch(() => "")).slice(0, 300);
      throw new Error(`login of ${this.p.email} did not leave /login (at ${page.url()}, went through ${seen.join(" → ")}; page: ${body}): ${String(e.message).split("\n")[0]}`);
    } finally {
      page.off("framenavigated", onNav);
      page.off("requestfailed", onFail);
    }
    await this.accounts();
    log("signed in", this.p.email);
  }

  async accounts() {
    this.act("accounts");
    await this.page.goto(this.urls.fund("/accounts"));
    await this.page.getByText(T.signingCard).first().waitFor({ timeout: 60_000 });
  }

  /** Step-up dialog answered with the login passkey ("Confirm with a passkey"); false when no dialog or no such button. */
  async answerStepUpWithPasskey(waitMs = 5_000) {
    const pw = this.page.locator(T.reauthPassword);
    try {
      await pw.waitFor({ state: "visible", timeout: waitMs });
    } catch {
      return false;
    }
    const btn = this.page.getByRole("button", { name: msgRe("auth.reauth.passkeyButton", { exact: true }) });
    if (!(await btn.count())) return false;
    await btn.click();
    await pw.waitFor({ state: "hidden", timeout: 30_000 });
    this.stepUps++;
    this.passkeyStepUps = (this.passkeyStepUps ?? 0) + 1;
    return true;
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
    this.act(`visit ${path}`);
    const res = await this.page.goto(this.urls.fund(path));
    await this.page.waitForLoadState("networkidle").catch(() => {});
    const text = flat(await this.page.locator("body").innerText().catch(() => ""));
    const broken = /application error|something went wrong|internal server error/i.test(text);
    return { status: res?.status() ?? 0, broken, text: text.slice(0, 200) };
  }

  /** Whether the browser holds a recent-auth proof cookie (for any host). */
  async hasStepUpProof() {
    return (await this.p.context.cookies()).some((c) => T.proofCookie.test(c.name));
  }

  /** Drops the recent-auth proof cookie so the next sensitive action has to ask again. */
  async forgetStepUp() {
    const cookies = await this.p.context.cookies();
    const keep = cookies.filter((c) => !T.proofCookie.test(c.name));
    await this.p.context.clearCookies();
    await this.p.context.addCookies(keep);
  }

  async hasSigningKey() {
    this.act("hasSigningKey");
    await this.accounts();
    return (await this.page.getByText(T.keyRegistered).count()) > 0;
  }

  /** Create (or with `replace`, replace) the signing passkey; returns the address shown. */
  async registerSigningKey({ replace = false } = {}) {
    this.act(replace ? "replace signing key" : "register signing key");
    const { page } = this;
    await this.accounts();
    if (this.signHost) {
      // The key card links to /key/<fundId> on the signing host (followed, not built).
      const link = page.locator(T.keyOnHost).or(page.locator(`${T.moveKeyNote} a`)).first();
      await link.waitFor({ timeout: 30_000 });
      await link.click();
      return this.registerOnKeyPage({ replace });
    }
    await page.getByRole("button", { name: replace ? T.replaceKey : T.createSigningKey }).first().click();
    const dialog = page.locator("[role=dialog]").last();
    let quorumAck = false;
    if (replace) {
      await dialog.getByText(T.replaceChecking).waitFor({ state: "hidden", timeout: 30_000 }).catch(() => {});
      const ack = dialog.locator(T.replaceQuorumAck);
      if (await ack.count()) {
        await ack.click();
        quorumAck = true;
      }
    }
    await dialog.getByRole("button", { name: replace ? T.replaceConfirm : T.createPasskey }).click();
    const stepped = await this.answerStepUp(8_000);
    const done = page.getByText(T.keyReady);
    const err = page.locator("[role=dialog] [role=alert]").filter({ hasNotText: T.keyReady });
    await Promise.race([done.waitFor({ timeout: 180_000 }), err.first().waitFor({ timeout: 180_000 })]);
    if (!(await done.count())) throw new Error(`key ${replace ? "replacement" : "registration"} refused: ${flat(await err.first().textContent())}`);
    const text = flat(await page.locator("[role=dialog]").last().innerText()).replace(/(0x[0-9a-fA-F]+)\s+([0-9a-fA-F]+)/g, "$1$2");
    const address = text.match(T.anyAddress)?.[0] ?? null;
    const notDeployed = (await page.getByText(T.keyNotDeployed).count()) > 0;
    // The dialog's title once done (fund.safes.passkey.registerTitle / replaceTitle).
    const title = flat(await page.locator("[role=dialog]").last().locator("h2, [id$=-title], [data-slot=dialog-title]").first().innerText().catch(() => ""));
    await page.getByRole("button", { name: T.close }).last().click();
    return { address, deployed: !notDeployed, stepped, quorumAck, title };
  }

  /**
   * Create a Safe. `ownerEmails`: team members; `externals`: [{ address, label,
   * holder: "<team member name>" | { name } }]. Returns { id, address, stepped, review }.
   */
  async createSafe({ name, ownerEmails, externals = [], threshold }) {
    this.act("createSafe");
    const { page } = this;
    await this.accounts();
    await page.getByRole("button", { name: T.newAccount }).click();
    const kind = page.getByRole("radio", { name: T.safeKind });
    if (await kind.count()) await kind.click();
    await page.fill(T.safeName, name);
    const dialog = page.locator("[role=dialog]").last();
    for (const email of ownerEmails) {
      const box = dialog.getByRole("checkbox", { name: new RegExp(email.replace(/[.]/g, "\\.")) });
      await box.waitFor({ timeout: 30_000 });
      for (let i = 0; i < 40 && !(await box.isEnabled()); i++) await sleep(250);
      if ((await box.getAttribute("aria-checked")) !== "true") await box.click();
    }
    for (const [i, ext] of externals.entries()) {
      const n = i + 1;
      await dialog.getByRole("button", { name: T.addExternal }).click();
      await dialog.getByLabel(T.externalAddress(n)).fill(ext.address);
      await dialog.getByLabel(T.externalName(n)).fill(ext.label);
      const holders = dialog.getByLabel(T.holderSelect);
      if (await holders.count()) {
        const sel = holders.nth(i);
        if (typeof ext.holder === "string") await sel.selectOption({ label: ext.holder });
        else {
          await sel.selectOption({ label: T.holderOther });
          await dialog.getByLabel(T.holderName).nth(await this.otherIndex(dialog, i)).fill(ext.holder.name);
        }
        await dialog.getByRole("checkbox", { name: T.holderAck }).nth(i).click();
      }
    }
    await this.setStepper(dialog, T.threshold, threshold);
    let review = null;
    const reviewBtn = dialog.getByRole("button", { name: T.review });
    if (await reviewBtn.count()) {
      await reviewBtn.click();
      await dialog.getByText(T.reviewHeading).first().waitFor({ timeout: 30_000 });
      review = flat(await dialog.innerText());
    }
    await dialog.getByRole("button", { name: T.createSafe }).click();
    const stepped = await this.answerStepUp(5_000);
    await page.waitForURL(/\/accounts\/safes\/[^/?]+/, { timeout: 240_000 });
    const id = page.url().match(/\/accounts\/safes\/([^/?#]+)/)[1];
    await page.getByText(T.active).first().waitFor({ timeout: 240_000 });
    const address = flat(await page.locator("header").getByText(T.fullAddress).first().textContent());
    return { id, address, stepped, review };
  }

  /** Index among the "Holder's name" inputs of external row `i` (only rows with a typed holder have one). */
  async otherIndex(dialog, i) {
    const selects = await dialog.getByLabel(T.holderSelect).all();
    let k = 0;
    for (let j = 0; j < i; j++) {
      const txt = await selects[j].evaluate((s) => s.selectedOptions[0]?.textContent ?? "");
      if (txt.startsWith("Someone")) k++;
    }
    return k;
  }

  async setStepper(scope, outputSel, want) {
    for (let i = 0; i < 10; i++) {
      const v = Number(flat(await scope.locator(outputSel).first().textContent()));
      if (v === want) return;
      await scope.getByRole("button", { name: v < want ? T.more : T.fewer }).first().click();
    }
    throw new Error(`could not set ${outputSel} to ${want}`);
  }

  async openSafe(id, tab) {
    await this.page.goto(this.urls.fund(`/accounts/safes/${id}${tab ? `?tab=${tab}` : ""}`));
    await this.page.locator("h1").first().waitFor();
  }

  /** Clicks Refresh (sync with the chain and the transaction service) on the Safe page. */
  async refreshSafe(safeId) {
    this.act("refreshSafe");
    await this.openSafe(safeId, "signers");
    const btn = this.page.getByRole("button", { name: T.refresh }).first();
    await btn.click();
    await sleep(1_500);
    await this.page.waitForLoadState("networkidle").catch(() => {});
    await this.openSafe(safeId, "signers");
  }

  /** Full owner addresses listed on the Signers tab. */
  async ownerAddresses(safeId) {
    this.act("ownerAddresses");
    await this.openSafe(safeId, "signers");
    const text = await this.page.locator("main").innerText();
    return [...new Set([...text.matchAll(/0x[0-9a-fA-F]{40}/g)].map((m) => m[0].toLowerCase()))];
  }

  /** Propose a transfer; `token` is the option text prefix (symbol), "native", or null. */
  async proposeTransfer(safeId, { to, amount, token, sign = true, beforeSubmit }) {
    this.act("proposeTransfer");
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
    // beforeSubmit: runs with the filled form open (e.g. to change the database under a loaded page).
    if (beforeSubmit) await beforeSubmit();
    return this.submitProposal({ sign });
  }

  /**
   * Clicks Propose (or `button`) in the open dialog, answers step-up, then
   * goes through the signing dialog if it opens (new code) and waits for the
   * result text. Returns { text, stepped, sign } (sign = readSignDialog facts).
   */
  async submitProposal({ button = T.propose, sign = true } = {}) {
    const { page } = this;
    // button null: the proposal was already started by the caller (e.g. a card button).
    if (button) await page.locator("[role=dialog]").last().getByRole("button", { name: button }).click();
    const stepped = await this.answerStepUp(5_000);
    const result = page.getByText(T.proposedResult).first();
    const signDialog = page.locator("[role=dialog]").filter({ hasText: T.signTitle });
    const anyDialog = page.locator("[role=dialog]");
    const err = page.locator("[role=dialog] [role=alert]").filter({ hasNotText: T.signTitle });
    let facts = null;
    // Poll: the signing dialog (new code), a result text, an error, or every dialog closed (a rejection).
    const end = Date.now() + 180_000;
    let text = null;
    let error = null;
    // With the signing host on, the fund page may show its result, or close the dialog, shortly
    // before the browser leaves for /t/<id>: wait for that once before taking the proposal as finished.
    let waited = false;
    const goingToSignHost = async () => {
      if (!this.signHost || waited) return false;
      waited = true;
      await this.waitSignHost(/^\/t\//, 20_000).catch(() => {});
      return this.onSignHost();
    };
    while (Date.now() < end) {
      // With the signing host on, proposing navigates there (useProposeAndSign).
      if (this.signHost && this.onSignHost()) {
        const r = await this.signHere({ sign });
        facts = r.facts;
        if (r.error && sign && facts.state === "ready") facts.signError = r.error;
        text = facts.state;
        break;
      }
      if (!facts && (await signDialog.count())) {
        facts = await this.readSignDialog();
        if (facts.state === "ready" && sign) {
          const r = await this.confirmSignDialog();
          if (r.error) facts.signError = r.error;
        } else await this.closeSignDialog();
        continue;
      }
      if (await result.count()) {
        if (await goingToSignHost()) continue;
        text = flat(await result.textContent());
        break;
      }
      if (await err.count()) {
        const t = flat(await err.first().textContent().catch(() => ""));
        if (t && !T.proposedResult.test(t)) {
          error = t;
          break;
        }
      }
      if (!(await anyDialog.count())) {
        if (await goingToSignHost()) continue;
        break;
      }
      await sleep(300);
    }
    await page.getByRole("button", { name: T.close }).last().click({ timeout: 2_000 }).catch(() => {});
    await page.keyboard.press("Escape").catch(() => {});
    if (error && !facts) throw new Error(`proposal refused: ${error}`);
    if (facts?.state === "blocked") throw new Error(`signing dialog blocked: ${facts.text.slice(0, 200)}`);
    if (facts?.signError) throw new Error(`signing failed: ${facts.signError}`);
    return { text: text ?? error, stepped, sign: facts };
  }

  async proposeAddOwner(safeId, { external, memberLabel, threshold }) {
    this.act("proposeAddOwner");
    const { page } = this;
    await this.openSafe(safeId, "signers");
    await page.getByRole("button", { name: T.addOwner }).click();
    const dialog = page.locator("[role=dialog]").last();
    if (external) {
      await dialog.getByRole("radio", { name: T.modeExternal }).click();
      const byId = page.locator(`#add-owner-address-${safeId}`);
      if (await byId.count()) {
        await byId.fill(external.address);
        await page.fill(`#add-owner-label-${safeId}`, external.label);
      } else {
        await dialog.getByLabel(T.ownerAddress).fill(external.address);
        await dialog.getByLabel(T.ownerLabel).fill(external.label);
      }
      const holders = dialog.getByLabel(T.holderSelect);
      if (await holders.count()) {
        if (typeof external.holder === "string") await holders.selectOption({ label: external.holder });
        else {
          await holders.selectOption({ label: T.holderOther });
          await dialog.getByLabel(T.holderName).fill(external.holder?.name ?? "E2E holder");
        }
        await dialog.getByRole("checkbox", { name: T.holderAck }).click();
      }
    } else {
      await dialog.getByRole("radio", { name: T.modeMember }).click().catch(() => {});
      const sel = dialog.locator("select").first();
      const options = await sel.locator("option").evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent })));
      const hit = options.find((o) => o.v && o.t.includes(memberLabel));
      if (!hit) throw new Error(`member ${memberLabel} not offered: ${JSON.stringify(options)}`);
      await sel.selectOption(hit.v);
    }
    if (threshold) await this.setStepper(dialog, `#add-owner-threshold-${safeId}`, threshold);
    return this.submitProposal();
  }

  /** The swap button of the "Move to passkeys" banner for the row naming `who`; signs if a dialog opens. */
  async proposeSwapFromBanner(safeId, who) {
    this.act("proposeSwapFromBanner");
    const { page } = this;
    await this.openSafe(safeId, "signers");
    await page.getByText(T.moveToPasskeys).first().waitFor({ timeout: 30_000 });
    const row = page.locator("li", { hasText: who }).filter({ has: page.getByRole("button", { name: T.proposeSwap }) }).last();
    const btn = row.getByRole("button", { name: T.proposeSwap });
    await btn.waitFor({ timeout: 10_000 });
    await btn.click();
    const stepped = await this.answerStepUp(5_000);
    if (this.signHost) {
      await this.waitSignHost(/^\/t\//, 60_000);
      const r = await this.signHere();
      if (r.error) throw new Error(`swap signing on the signing host: ${r.error}`);
      return { stepped, sign: r.facts };
    }
    const signDialog = page.locator("[role=dialog]").filter({ hasText: T.signTitle });
    let facts = null;
    try {
      await signDialog.first().waitFor({ timeout: 20_000 });
      facts = await this.readSignDialog();
      if (facts.state === "ready") await this.confirmSignDialog();
      else await this.closeSignDialog();
    } catch {
      // old code: no signing dialog
    }
    await sleep(2_000);
    await page.waitForLoadState("networkidle");
    return { stepped, sign: facts };
  }


  // ---------- signing host ----------

  /** Is the page on the signing host (optionally on a path matching `re`)? */
  onSignHost(re) {
    try {
      const u = new URL(this.page.url());
      return u.host === this.signHost && (!re || re.test(u.pathname));
    } catch {
      return false;
    }
  }

  async waitSignHost(re, timeout = 60_000) {
    await this.page.waitForURL((u) => u.host === this.signHost && re.test(u.pathname), { timeout });
  }

  /**
   * On /key/<fundId>: register (or replace) the key there, answer step-up, read the
   * done state, follow the back link. Returns what registerSigningKey returns.
   */
  async registerOnKeyPage({ replace = false, mode = null, stepUpWith = "password" } = {}) {
    const { page } = this;
    await this.waitSignHost(/^\/key\//);
    await page.locator(T.keyPage).or(page.locator(T.keyNotFound)).first().waitFor({ timeout: 60_000 });
    if (await page.locator(T.keyNotFound).count()) throw new Error(`key page: not found / not allowed for ${this.p.email}`);
    const start = page.locator(T.keyStart);
    await start.waitFor({ timeout: 30_000 });
    let quorumAck = false;
    // An older key offers "move" (default) and "lost": record the default, pick `mode` when asked.
    const modes = { offered: (await page.locator(T.keyModeMove).count()) > 0, defaultMove: await page.locator(T.keyModeMove).isChecked().catch(() => false) };
    if (mode && modes.offered) await page.locator(mode === "lost" ? T.keyModeLost : T.keyModeMove).check();
    modes.used = modes.offered ? ((await page.locator(T.keyModeLost).isChecked()) ? "lost" : "move") : null;
    // A replacement loads its risks first; when there are some, the box must be ticked.
    const quorumNote = page.locator(T.keyQuorum).or(page.locator(T.keyMoveQuorum));
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      if ((await quorumNote.count()) && !(await page.locator(T.keyQuorumCheck).isChecked())) {
        await page.locator(T.keyQuorumCheck).check();
        quorumAck = true;
      }
      if (await start.isEnabled()) break;
      await sleep(300);
    }
    modes.quorumNote = (await page.locator(T.keyMoveQuorum).count()) ? "move" : (await page.locator(T.keyQuorum).count()) ? "lost" : null;
    await start.click();
    const stepped = stepUpWith === "passkey" ? await this.answerStepUpWithPasskey(10_000) : await this.answerStepUp(10_000);
    const done = page.locator(T.keyDone);
    const err = page.locator(T.keyError).or(page.locator('[data-testid="key-network"]')).or(page.locator('[data-testid="key-cancelled"]'));
    await Promise.race([done.waitFor({ timeout: 180_000 }), err.first().waitFor({ timeout: 180_000 })]);
    if (!(await done.count())) throw new Error(`key ${replace ? "replacement" : "registration"} on the signing host refused: ${flat(await err.first().innerText())}`);
    const address = flat(await done.locator('[data-testid="key-address"]').first().innerText()).match(/0x[0-9a-fA-F]{40}/)?.[0] ?? null;
    const heading = flat(await page.locator(T.stateHeading).or(done.locator("h1, h2")).first().innerText().catch(() => ""));
    const titleKind = msgRe("signing.key.done.titleReplace").test(heading) ? "replace" : msgRe("signing.key.done.titleRegister").test(heading) ? "register" : "?";
    const deployed = !(await page.locator(T.keyDeployFailed).count());
    await this.backFromSignHost();
    return { address, deployed, stepped, quorumAck, modes, title: heading, titleKind, onHost: true };
  }

  /**
   * Reads /t/<id>: state ready / blocked / done / problem:<name>, the nonce from
   * the heading, the safeTxHash and the facts block (same shape as readSignDialog).
   */
  async readSignPage() {
    const { page } = this;
    const any = page
      .locator(T.signConfirm)
      .or(page.locator(T.signBlocked))
      .or(page.locator(T.signingProblem))
      .or(page.locator(T.signingSigned))
      .or(page.locator(T.signingExecuted));
    await any.first().waitFor({ timeout: 60_000 });
    const main = page.locator("main").first();
    const text = flat(await main.innerText());
    let state = "error";
    let problem = null;
    if (await page.locator(T.signConfirm).count()) state = "ready";
    else if (await page.locator(T.signBlocked).count()) state = "blocked";
    else if (await page.locator(T.signingProblem).count()) {
      problem = (await page.locator(T.signingProblem).first().getAttribute("data-testid")).replace("signing-problem-", "");
      state = problem === "serverBlocked" ? "blocked" : `problem:${problem}`;
    } else if (await page.locator(T.signingExecuted).count()) state = "done:executed";
    else if (await page.locator(T.signingSigned).count()) state = "done:signed";
    const heading = flat(await page.locator(T.stateHeading).first().innerText().catch(() => ""));
    const nonce = Number(heading.match(/#(\d+)/)?.[1] ?? text.match(/#(\d+)/)?.[1] ?? NaN);
    const factsText = flat(await page.locator(T.txFacts).first().innerText().catch(() => ""));
    const hash = (factsText || text).match(new RegExp(`${T.hashLabel}\\s*(0x[0-9a-fA-F]{64})`))?.[1]?.toLowerCase() ?? null;
    // Owner and token marks (sign-pages round 3): by test id, the badge by its message.
    const factsBox = page.locator(T.txFacts).first();
    const marks = {
      unknownAddress: await factsBox.getByText(msgRe("fund.safes.verify.unknownAddress", { exact: true })).count().catch(() => 0),
      compareHints: await factsBox.locator(T.ownerCompareHint).count().catch(() => 0),
      unknownTokens: await factsBox.locator(T.unknownToken).count().catch(() => 0),
      unknownTokenText: flat(await factsBox.locator(T.unknownToken).first().innerText({ timeout: 1_000 }).catch(() => "")),
    };
    this.lastSign = { state, problem, nonce, hash, facts: factsText, text, marks, legacy: false, onHost: true, url: page.url() };
    return this.lastSign;
  }

  /** Clicks Sign on /t/<id> and waits for the outcome: { ok, executed } or { error, problem }. */
  async confirmSignPage() {
    const { page } = this;
    await page.locator(T.signConfirm).click();
    const outcome = page
      .locator(T.signingSigned)
      .or(page.locator(T.signingExecuted))
      .or(page.locator(T.signingProblem))
      .or(page.locator('[data-testid="signing-cancelled"]'))
      .or(page.locator("main [role=alert]"));
    await outcome.first().waitFor({ timeout: 180_000 });
    if (await page.locator(T.signingExecuted).count()) return { ok: true, executed: true };
    if (await page.locator(T.signingSigned).count()) return { ok: true, executed: false };
    const problem = (await page.locator(T.signingProblem).first().getAttribute("data-testid").catch(() => null))?.replace("signing-problem-", "") ?? null;
    const error = flat(await outcome.first().innerText().catch(() => "")) || "signing failed";
    return { error, problem };
  }

  /** Follows the signing host's back link (or, without one, goes to the fund's accounts). */
  async backFromSignHost() {
    const { page } = this;
    const back = page.locator(T.signingBack).first();
    if (await back.count()) {
      await back.click();
      await page.waitForURL((u) => u.host !== this.signHost, { timeout: 60_000 });
    } else {
      await page.goto(this.urls.fund("/accounts"));
    }
    await page.waitForLoadState("networkidle").catch(() => {});
  }

  /**
   * On /t/<id>: read the facts, run `verify(facts)`, sign (unless `sign` is false),
   * go back. Returns { facts, ok, executed } or { facts, error, blocked, problem }.
   */
  async signHere({ sign = true, verify, stay = false } = {}) {
    await this.waitSignHost(/^\/t\//);
    const facts = await this.readSignPage();
    if (facts.state !== "ready" || !sign) {
      if (!stay) await this.backFromSignHost();
      return facts.state === "ready" ? { facts } : { facts, error: facts.text.slice(0, 300), blocked: facts.state === "blocked", problem: facts.problem };
    }
    if (verify) await verify(facts);
    const r = await this.confirmSignPage();
    if (!stay) await this.backFromSignHost();
    return { facts, ...r };
  }

  /**
   * The card of the pending list for `#nonce`: the innermost block showing the
   * number and an action button. Two cards can share a nonce (a transfer and
   * its rejection): `match` (text or regex, e.g. /Rejection/) picks one, else
   * the first that is not a rejection.
   */
  pendingCard(nonce, match) {
    const page = this.page;
    const action = page.getByRole("button", { name: /^(sign|reject|withdraw|retry)$/i }).or(page.locator(T.signOnHost));
    const blocks = () => page.locator("#pending").locator("li, article, div").filter({ hasText: nonceRe(nonce) }).filter({ has: action });
    const cards = blocks().filter({ hasNot: page.locator("li, article, div").filter({ hasText: nonceRe(nonce) }).filter({ has: action }) });
    if (match) return cards.filter({ hasText: match }).first();
    const plain = cards.filter({ hasNotText: T.rejectionCard });
    return plain.first();
  }

  async pendingNonces(safeId) {
    this.act("pendingNonces");
    await this.openSafe(safeId);
    await this.page.waitForLoadState("networkidle");
    if (!(await this.page.locator("#pending").count())) return [];
    const text = await this.page.locator("#pending").innerText();
    return [...new Set([...text.matchAll(/#(\d+)/g)].map((m) => Number(m[1])))];
  }

  /**
   * Reads the open signing dialog: state ready / blocked / error, the
   * nonce, the hash shown under "Safe transaction hash" and the facts text.
   */
  async readSignDialog() {
    const { page } = this;
    const dialog = page.locator("[role=dialog]").filter({ hasText: T.signTitle }).last();
    const ready = dialog.locator(T.signConfirm);
    const blocked = dialog.locator(T.signBlocked);
    const error = dialog.locator("[role=alert]");
    const legacy = dialog.getByRole("button", { name: T.signWithPasskey });
    await Promise.race([
      ready.waitFor({ timeout: 60_000 }),
      blocked.waitFor({ timeout: 60_000 }),
      error.first().waitFor({ timeout: 60_000 }),
      legacy.waitFor({ timeout: 60_000 }),
    ]).catch(() => {});
    const text = flat(await dialog.innerText());
    const state = (await blocked.count()) ? "blocked" : (await ready.count()) || (await legacy.count()) ? "ready" : "error";
    const nonce = Number(text.match(/Sign transaction #(\d+)/)?.[1] ?? NaN);
    const hash = text.match(new RegExp(`${T.hashLabel}\\s*(0x[0-9a-fA-F]{64})`))?.[1]?.toLowerCase() ?? null;
    const facts = flat(await dialog.locator(T.txFacts).innerText().catch(() => ""));
    // Old code: a dialog with only "Sign with passkey", no facts, no hash.
    const isLegacy = !(await ready.count()) && !(await blocked.count()) && (await legacy.count()) > 0;
    this.lastSign = { state, nonce, hash, facts, text, legacy: isLegacy };
    return this.lastSign;
  }

  async confirmSignDialog() {
    const { page } = this;
    const dialog = page.locator("[role=dialog]").filter({ hasText: T.signTitle }).last();
    const btn = (await dialog.locator(T.signConfirm).count()) ? dialog.locator(T.signConfirm) : dialog.getByRole("button", { name: T.signWithPasskey });
    await btn.click();
    const stepped = await this.answerStepUp(3_000);
    const end = Date.now() + 120_000;
    while (Date.now() < end) {
      if (!(await dialog.isVisible().catch(() => false))) return { ok: true, stepped };
      const alert = dialog.locator("[role=alert]");
      if (await alert.count()) {
        const t = flat(await alert.first().textContent());
        if (t) return { error: t, stepped };
      }
      await sleep(500);
    }
    return { error: "the signing dialog did not close", stepped };
  }

  async closeSignDialog() {
    const dialog = this.page.locator("[role=dialog]").filter({ hasText: T.signTitle }).last();
    const btn = dialog.getByRole("button", { name: /^(close|cancel)$/i }).last();
    if (await btn.count()) await btn.click().catch(() => {});
    else await this.page.keyboard.press("Escape").catch(() => {});
  }

  /**
   * Sign the pending transaction with this nonce through the signing dialog.
   * Returns { ok, facts } or { error, blocked, facts }; `noButton` when the
   * card offers no Sign (mismatch or not an owner).
   */
  async signPending(safeId, nonce, { verify, match } = {}) {
    this.act(`signPending #${nonce}`);
    const { page } = this;
    await this.openSafe(safeId);
    const card = this.pendingCard(nonce, match);
    if (!(await card.count())) return { error: `no pending #${nonce}`, noButton: true };
    if (this.signHost && (await card.locator(T.signOnHost).count())) {
      // The card's Sign is a link to /t/<id> on the signing host.
      await card.locator(T.signOnHost).first().click();
      const r = await this.signHere({ verify });
      return r;
    }
    const open = (await card.locator(T.signOpen).count()) ? card.locator(T.signOpen) : card.getByRole("button", { name: T.sign });
    if (!(await open.count())) {
      const mismatch = (await card.locator(T.txMismatch).count()) > 0;
      return { error: `no Sign button on #${nonce}${mismatch ? " (marked as not matching its proposal)" : ""}`, noButton: true, mismatch };
    }
    await open.first().click();
    const facts = await this.readSignDialog();
    if (facts.state !== "ready") {
      await this.closeSignDialog();
      return { error: facts.text.slice(0, 300), blocked: facts.state === "blocked", facts };
    }
    if (verify) await verify(facts);
    const r = await this.confirmSignDialog();
    await page.waitForLoadState("networkidle");
    return { ...r, facts };
  }

  /** State of the pending card: text, whether it is marked mismatching, which buttons it offers. */
  async pendingCardState(safeId, nonce) {
    this.act(`pendingCardState #${nonce}`);
    await this.openSafe(safeId);
    const card = this.pendingCard(nonce);
    if (!(await card.count())) return null;
    return {
      text: flat(await card.innerText()),
      mismatch: (await card.locator(T.txMismatch).count()) > 0,
      canSign: (await card.locator(T.signOpen).count()) + (await card.getByRole("button", { name: T.sign }).count()) + (await card.locator(T.signOnHost).count()) > 0,
      canReject: (await card.getByRole("button", { name: T.reject }).count()) > 0,
      canWithdraw: (await card.getByRole("button", { name: T.withdraw }).count()) > 0,
    };
  }

  /** Reject the pending #nonce: proposes the rejection and signs it if the dialog opens. */
  async rejectPending(safeId, nonce) {
    this.act(`rejectPending #${nonce}`);
    await this.openSafe(safeId);
    await this.pendingCard(nonce).getByRole("button", { name: T.reject }).click();
    return this.submitProposal({ button: T.proposeRejection });
  }

  /** Withdraw the pending #nonce; { withdrawn } or { refused: text }. */
  async withdrawPending(safeId, nonce) {
    this.act(`withdrawPending #${nonce}`);
    const { page } = this;
    await this.openSafe(safeId);
    await this.pendingCard(nonce).getByRole("button", { name: T.withdraw }).click();
    const dialog = page.locator("[role=dialog]").last();
    const confirm = dialog.getByRole("button", { name: T.withdrawConfirm });
    await Promise.race([confirm.waitFor({ timeout: 15_000 }), dialog.getByText(T.withdrawMirrored).waitFor({ timeout: 15_000 })]).catch(() => {});
    if (!(await confirm.count())) {
      const text = flat(await dialog.innerText());
      await page.keyboard.press("Escape").catch(() => {});
      return { refused: text.slice(0, 200) };
    }
    await confirm.click();
    const stepped = await this.answerStepUp(5_000);
    await dialog.waitFor({ state: "hidden", timeout: 30_000 }).catch(() => {});
    const err = flat(await dialog.locator("[role=alert]").first().innerText({ timeout: 500 }).catch(() => ""));
    await page.waitForLoadState("networkidle");
    if (err && (await dialog.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape").catch(() => {});
      return { refused: err, stepped };
    }
    return { withdrawn: true, stepped };
  }

  /**
   * What the Safe page shows about its address: the red / amber notice, the
   * confirm button, the copy button next to the address, the deposit note,
   * and whether Propose transfer is offered.
   */
  async addressState(safeId) {
    this.act("addressState");
    const { page } = this;
    await this.openSafe(safeId);
    await page.waitForLoadState("networkidle").catch(() => {});
    const header = page.locator("main header").first();
    return {
      differs: (await page.locator(T.addressDiffers).count()) > 0,
      unproven: (await page.locator(T.addressUnproven).count()) > 0,
      confirmButton: (await page.locator(T.confirmAddressOpen).count()) > 0,
      copy: (await header.getByRole("button", { name: T.copyLabel() }).count()) > 0,
      depositCheck: (await page.locator(T.depositCheck).count()) > 0,
      canPropose: (await page.getByRole("button", { name: T.proposeTransfer }).count()) > 0,
      refresh: (await page.getByRole("button", { name: T.refresh }).count()) > 0,
    };
  }

  /**
   * Confirm the Safe's address from the amber notice. Returns what the dialog
   * showed ({ address, owners, thresholdText }) and { stepped, error }.
   */
  async confirmAddress(safeId) {
    this.act("confirmAddress");
    const { page } = this;
    await this.openSafe(safeId);
    await page.locator(T.confirmAddressOpen).click();
    const dialog = page.locator("[role=dialog]").filter({ has: page.locator(T.confirmAddressSubmit) }).last();
    const value = dialog.locator(T.confirmAddressValue);
    await Promise.race([value.waitFor({ timeout: 60_000 }), dialog.locator("[role=alert]").first().waitFor({ timeout: 60_000 })]).catch(() => {});
    if (!(await value.count())) {
      const error = flat(await dialog.innerText());
      await page.keyboard.press("Escape").catch(() => {});
      return { error: `confirm dialog shows no address: ${error.slice(0, 200)}` };
    }
    const address = flat(await value.innerText());
    const owners = (await dialog.locator("ul li .font-mono, ul li span").allInnerTexts()).map(flat).filter((t) => /^0x[0-9a-fA-F]{40}$/.test(t));
    const ownersLine = msgRe("fund.safes.detail.confirmAddress.ownersOnChain");
    const text = flat(await dialog.innerText());
    const thresholdText = text.match(ownersLine)?.[0] ?? null;
    // Base UI checkbox: the visible control has the checkbox role (the id may sit on a hidden input).
    const box = dialog.getByRole("checkbox");
    await ((await box.count()) ? box.first() : dialog.locator(`label[for="${T.confirmAddressCheck.slice(1)}"]`)).click();
    await dialog.locator(T.confirmAddressSubmit).click();
    const stepped = await this.answerStepUp(8_000);
    const end = Date.now() + 60_000;
    let error = null;
    while (Date.now() < end) {
      if (!(await dialog.isVisible().catch(() => false))) break;
      const alert = dialog.locator("[role=alert]").filter({ hasNotText: /^$/ });
      if (await alert.count()) {
        error = flat(await alert.first().innerText());
        if (error) break;
      }
      await sleep(300);
    }
    if (error) await page.keyboard.press("Escape").catch(() => {});
    await page.waitForLoadState("networkidle").catch(() => {});
    return { address, owners, thresholdText, text, stepped, error };
  }

  /**
   * Sign #nonce, but run `beforeConfirm` with the signing dialog open and its
   * facts read (to change the database under a loaded dialog). { ok } or { error }.
   */
  async signPendingAfter(safeId, nonce, beforeConfirm) {
    return this.signPending(safeId, nonce, { verify: beforeConfirm });
  }

  /** Clicks Refresh on an already loaded Safe page (no reload first). */
  async clickRefreshHere() {
    this.act("refresh (loaded page)");
    const btn = this.page.getByRole("button", { name: T.refresh }).first();
    await btn.click();
    await sleep(2_000);
    await this.page.waitForLoadState("networkidle").catch(() => {});
    const alert = this.page.locator("[role=alert]").filter({ hasText: msgRe("fund.safes.errors.address_mismatch") });
    return { mismatchShown: (await alert.count()) > 0 };
  }

  /** Convert dialog: pair (option text prefix), amount, quote; optionally Propose (+ sign). */
  async convert(safeId, { pair, amount, propose = false }) {
    this.act(`convert ${pair ?? ""} ${amount}`);
    const { page } = this;
    await this.openSafe(safeId);
    const btn = page.getByRole("button", { name: T.convert });
    if (!(await btn.count())) return { offered: false };
    await btn.click();
    const dialog = page.locator("[role=dialog]").last();
    const pairSel = page.locator(`#safe-convert-pair-${safeId}`);
    if (pair && (await pairSel.count())) {
      const options = await pairSel.locator("option").evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent })));
      const hit = options.find((o) => o.t.replace(/\s+/g, " ").startsWith(pair));
      if (!hit) throw new Error(`no pair ${pair}: ${JSON.stringify(options)}`);
      await pairSel.selectOption(hit.v);
    }
    await page.fill(`#safe-convert-amount-${safeId}`, String(amount));
    await dialog.getByRole("button", { name: T.getQuote }).click();
    await this.answerStepUp(3_000);
    const quote = dialog.getByText(/^Minimum/);
    const alert = dialog.locator("[role=alert]");
    await Promise.race([quote.first().waitFor({ timeout: 60_000 }), alert.first().waitFor({ timeout: 60_000 })]).catch(() => {});
    const out = {
      offered: true,
      quoted: (await quote.count()) > 0,
      belowFloor: (await dialog.getByText(T.belowFloor).count()) > 0,
      error: (await alert.count()) ? flat(await alert.first().textContent()) : null,
      proposeEnabled: await dialog.getByRole("button", { name: T.propose }).isEnabled().catch(() => false),
      text: flat(await dialog.innerText()).slice(0, 600),
    };
    if (propose && out.proposeEnabled) {
      try {
        out.proposal = await this.submitProposal();
      } catch (e) {
        out.proposeError = String(e.message);
      }
    } else {
      await page.keyboard.press("Escape").catch(() => {});
    }
    return out;
  }

  /** Conversions card: "Propose next step" (the second Safe transaction), signed in the dialog. */
  async conversionNextStep(safeId) {
    this.act("conversionNextStep");
    await this.openSafe(safeId);
    const btn = this.page.getByRole("button", { name: T.nextStep }).first();
    await btn.waitFor({ timeout: 30_000 });
    await btn.click();
    return this.submitProposal({ button: null });
  }

  /** Team page: change the role of the member row showing `email`; returns { stepped, error }. */
  async changeRole(email, roleLabel) {
    this.act(`changeRole ${email} → ${roleLabel}`);
    const { page } = this;
    await page.goto(this.urls.fund("/team"));
    const row = page.locator("li, tr").filter({ hasText: email }).filter({ has: page.getByLabel(T.roleSelect) }).last();
    await row.getByLabel(T.roleSelect).selectOption({ label: roleLabel });
    const stepped = await this.answerStepUp(6_000);
    await sleep(1_500);
    await page.waitForLoadState("networkidle");
    const error = flat(await row.locator("[role=alert], .text-destructive").first().textContent({ timeout: 1_000 }).catch(() => "")) || null;
    return { stepped, error };
  }

  /** Team page: invite `email` as `roleLabel`; returns { stepped, error }. */
  async invite(email, roleLabel) {
    this.act(`invite ${email} as ${roleLabel}`);
    const { page } = this;
    await page.goto(this.urls.fund("/team"));
    await page.getByRole("button", { name: T.invite }).click();
    const dialog = page.locator("[role=dialog]").last();
    await dialog.locator(T.inviteEmail).fill(email);
    await dialog.locator(T.inviteRole).selectOption({ label: roleLabel });
    await dialog.getByRole("button", { name: T.sendInvite }).click();
    const stepped = await this.answerStepUp(6_000);
    await dialog.waitFor({ state: "hidden", timeout: 20_000 }).catch(() => {});
    const error = (await dialog.isVisible().catch(() => false)) ? flat(await dialog.locator("[role=alert]").first().textContent().catch(() => "")) : null;
    return { stepped, error };
  }
}
