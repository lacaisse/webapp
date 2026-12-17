// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { createContext, useContext, useEffect, type ReactNode } from "react";

// Client side of the signing host switch (SIGNING_HOST). The server decides
// (signing-links.ts) and passes plain strings; null means the in-page
// ceremonies of release 1 stay as they are.

export type SigningLinks = {
  host: string; // shown in texts, e.g. sign.example.org
  txBase: string; // `<signing origin>/t/`
  keyUrl: string; // `<signing origin>/key/<fundId>`
};

const SigningLinksContext = createContext<SigningLinks | null>(null);

export function SigningLinksProvider({ links, children }: { links: SigningLinks | null; children: ReactNode }) {
  const router = useRouter();
  const on = links !== null;
  // The person comes back from the signing host by a link (a fresh load) or
  // by the browser's back button, which may restore this page from the
  // back/forward cache as it was before they signed: read it again then.
  useEffect(() => {
    if (!on) return;
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) router.refresh();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [on, router]);
  return <SigningLinksContext.Provider value={links}>{children}</SigningLinksContext.Provider>;
}

export function useSigningLinks(): SigningLinks | null {
  return useContext(SigningLinksContext);
}

const PATH_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Where `transactionId` is signed, or null (off, or an id that is not a plain path segment). */
export function transactionUrlOf(links: SigningLinks | null, transactionId: string): string | null {
  if (!links || !PATH_ID.test(transactionId)) return null;
  return `${links.txBase}${transactionId}`;
}

const MOVED_PATH = /^\/(?:t|key)\/[A-Za-z0-9_-]{1,64}$/;

/**
 * An action answered `signing_moved`: go to the signing page it names. The
 * URL is the server's own; it is still only followed when it is a plain
 * http(s) address with a /t/<id> or /key/<id> path and no credentials,
 * query or fragment (and, when this page knows the signing host, on that origin).
 * Returns true when the browser was sent away.
 */
export function followSigningMoved(res: unknown, links: SigningLinks | null = null): boolean {
  if (typeof res !== "object" || res === null) return false;
  const r = res as { code?: unknown; signingUrl?: unknown };
  if (r.code !== "signing_moved" || typeof r.signingUrl !== "string") return false;
  let url: URL;
  try {
    url = new URL(r.signingUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password || url.search || url.hash) return false;
  if (!MOVED_PATH.test(url.pathname)) return false;
  if (links && url.origin !== new URL(links.keyUrl).origin) return false;
  window.location.assign(url.href);
  return true;
}

/** "You sign on <host>" next to a link-button, or the plain note. */
export function SigningHostNote({ links, kind }: { links: SigningLinks; kind: "sign" | "key" }) {
  const t = useTranslations("fund.safes.signingHost");
  return (
    <span className="text-xs text-muted-foreground" data-testid="signing-host-note">
      {t(kind === "sign" ? "signOn" : "registerOn", { host: links.host })}
    </span>
  );
}
