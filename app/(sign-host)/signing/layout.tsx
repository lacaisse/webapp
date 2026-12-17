// SPDX-License-Identifier: AGPL-3.0-or-later
import { Lock } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";

import { getHostType } from "@/services/host/server";
import { signingHost } from "@/services/host/signing";
import { SUPPORTED_LOCALES } from "@/services/i18n/config";

// The signing host's pages (services/host/signing-paths.ts). proxy.ts
// reaches them only by rewriting the signing host's public paths, and 404s
// `/signing/*` everywhere else; this check is the second line.
//
// The app's own look and nothing of a fund: no logo, name, colour or theme,
// no external resource. The host name is printed as plain text so people
// learn to recognise the one address where they sign. The language links use
// `?lang=` (proxy.ts sets the cookie and redirects to the same path).

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("signing.meta");
  return { title: t("title"), robots: { index: false, follow: false } };
}

export default async function SigningLayout({ children }: { children: React.ReactNode }) {
  if ((await getHostType()) !== "sign") notFound();
  const t = await getTranslations("signing.shell");
  const tLocale = await getTranslations("locale");
  const locale = await getLocale();
  const host = signingHost() ?? "";

  return (
    <div className="flex flex-1 flex-col">
      <header className="border-b bg-card">
        <div className="mx-auto flex w-full max-w-xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 pt-3">
          <p className="font-display text-base font-semibold">{t("app")}</p>
          <nav aria-label={t("language")}>
            <ul className="flex items-center gap-1 text-xs">
              {SUPPORTED_LOCALES.map((l) => (
                <li key={l}>
                  <a
                    href={`?lang=${l}`}
                    hrefLang={l}
                    lang={l}
                    aria-label={tLocale(l)}
                    aria-current={l === locale ? "true" : undefined}
                    className="inline-flex h-8 min-w-8 items-center justify-center rounded-md px-1.5 font-medium text-muted-foreground uppercase outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=true]:bg-muted aria-[current=true]:text-foreground"
                  >
                    {l}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </div>
        <div className="mx-auto w-full max-w-xl space-y-0.5 px-4 pt-1 pb-3">
          <p className="flex items-center gap-1.5 text-sm" data-testid="signing-host-line">
            <Lock className="size-3.5 shrink-0 text-success" aria-hidden="true" />
            <span className="min-w-0 break-all">
              {t.rich("hostLine", {
                host,
                b: (chunks) => <strong className="font-mono font-semibold">{chunks}</strong>,
              })}
            </span>
          </p>
          <p className="text-xs text-muted-foreground">{t("hostHint")}</p>
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-6 px-4 py-6">{children}</main>
    </div>
  );
}
