// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from "next/link";
import { Check } from "lucide-react";
import { getTranslations } from "next-intl/server";

import { cn } from "@/lib/utils";

// Gnosis | Celo: the two networks of one account, as links so back, forward and
// shared addresses work. The current one is marked for screen readers
// (aria-current) and by a tick and a frame, not by colour alone.
export async function ChainSwitch({
  safeId,
  celoSafeId,
  current,
  tab,
}: {
  safeId: string; // the Gnosis row
  celoSafeId: string | null; // the Celo row, once active
  current: "gnosis" | "celo";
  tab: string | null; // kept when switching
}) {
  const t = await getTranslations("fund.safes.celo.switch");
  const query = tab ? { tab } : {};
  const links = [
    { chain: "gnosis", href: { pathname: `/accounts/safes/${safeId}`, query } },
    {
      chain: "celo",
      href: celoSafeId
        ? { pathname: `/accounts/safes/${celoSafeId}`, query }
        : { pathname: `/accounts/safes/${safeId}`, query: { chain: "celo" } },
    },
  ] as const;
  return (
    <nav className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5 text-sm">
      {links.map(({ chain, href }) => {
        const isCurrent = chain === current;
        return (
          <Link
            key={chain}
            href={href}
            aria-current={isCurrent ? "page" : undefined}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-md px-3 font-medium transition-colors",
              isCurrent
                ? "bg-background text-foreground shadow-sm ring-1 ring-foreground/10"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {isCurrent && <Check className="size-3.5" aria-hidden />}
            {t(chain)}
          </Link>
        );
      })}
    </nav>
  );
}
