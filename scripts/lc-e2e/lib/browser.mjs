// SPDX-License-Identifier: AGPL-3.0-or-later
// Chrome (the installed one, through playwright-core) with one browser
// context and one virtual WebAuthn authenticator per person, the way
// scripts/safe-passkeys-bench.mjs does it (CDP WebAuthn domain).

import { chromium } from "playwright-core";

import { log } from "./proc.mjs";

/** Chrome sending everything (localhost included) through the harness's front proxy. */
export async function launchChrome({ headed, proxyUrl }) {
  const browser = await chromium.launch({
    channel: "chrome",
    headless: !headed,
    args: [
      `--proxy-server=${proxyUrl}`,
      // Without this Chrome never proxies localhost.
      "--proxy-bypass-list=<-loopback>",
      "--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,AutofillServerCommunication,OptimizationHints,MediaRouter",
      // Chrome's own background traffic (it is refused anyway; this keeps the report readable).
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-domain-reliability",
      "--no-pings",
    ],
  });
  return browser;
}

async function addAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

/**
 * A person: their own context (cookies), one page they work in and the
 * authenticator attached to it. `hosts` get the `locale=en` cookie.
 * Requests to any non-local origin are aborted and recorded.
 */
export async function newPerson(browser, { email, hosts, egress, allowHosts = [] }) {
  // The front proxy answers with a throwaway certificate.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
  await context.addCookies(hosts.map((domain) => ({ name: "locale", value: "en", domain, path: "/", secure: true })));
  // Nothing leaves the machine from the browser either (CoW API, fonts, …).
  await context.route(
    (url) =>
      !/^(localhost|127\.0\.0\.1|[a-z0-9.-]+\.localhost)$/.test(url.hostname) &&
      !allowHosts.includes(url.hostname) &&
      /^(https?|wss?):$/.test(url.protocol),
    (route) => {
      const host = new URL(route.request().url()).host;
      egress.set(`browser:${host}`, (egress.get(`browser:${host}`) ?? 0) + 1);
      return route.abort("blockedbyclient");
    },
  );
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const errors = [];
  // CSP violations and uncaught page errors fail the flow they happen in (see run.mjs).
  const issues = [];
  page.on("pageerror", (e) => issues.push(`page error at ${page.url()}: ${String(e).slice(0, 300)}`));
  page.on("console", (m) => {
    const t = m.text();
    if (/Content Security Policy|Refused to (load|execute|connect|apply|frame|evaluate|create)/i.test(t)) {
      issues.push(`CSP at ${page.url()}: ${t.slice(0, 300)}`);
    }
  });
  await context.addInitScript(() => {
    window.addEventListener("securitypolicyviolation", (e) => {
      console.error(`Content Security Policy violation (event): ${e.disposition} ${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`);
    });
  });
  page.on("requestfailed", (r) => {
    const why = r.failure()?.errorText ?? "";
    if (!/ERR_ABORTED|BLOCKED_BY_CLIENT/i.test(why)) errors.push(`request failed: ${r.url().slice(0, 120)} ${why}`);
  });
  const auth = await addAuthenticator(page);
  log("person ready:", email);
  return {
    email,
    context,
    page,
    errors,
    issues,
    auth,
    credentials: async () => (await auth.cdp.send("WebAuthn.getCredentials", { authenticatorId: auth.authenticatorId })).credentials,
  };
}
