// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useEffect } from "react";
import { config as zodConfig } from "zod";

// zod probes `new Function` once to pick a faster parser; the script policy
// (lib/csp.ts) has no 'unsafe-eval', so the probe shows up as a violation
// report. jitless skips the probe. Set here because this module loads with
// the root layout, before any form validates.
zodConfig({ jitless: true });

// Under Cache Components the root layout's static shell can't read the locale
// cookie (no request context at prerender time), so `<html lang>` ships as the
// build-time default. This syncs it to the user's actual locale on the client,
// from the same `locale` cookie that `i18n/request.ts` reads on the server.
export function HtmlLang() {
  useEffect(() => {
    const match = document.cookie.match(/(?:^|;\s*)locale=([^;]+)/);
    const locale = match?.[1];
    if (locale) document.documentElement.lang = decodeURIComponent(locale);
  }, []);
  return null;
}
