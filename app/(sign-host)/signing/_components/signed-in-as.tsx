// SPDX-License-Identifier: AGPL-3.0-or-later
import { LogOut } from "lucide-react";
import { getTranslations } from "next-intl/server";

import { Button } from "@/components/ui/button";

// The account the page acts for, and a way out (the shared /auth/logout
// route, which signs out everywhere and comes back here to log in again).
export async function SignedInAs({ email, returnTo }: { email: string; returnTo: string | null }) {
  const t = await getTranslations("signing.common");
  const tCommon = await getTranslations("common");
  const action = returnTo ? `/auth/logout?return_to=${encodeURIComponent(returnTo)}` : "/auth/logout";
  return (
    <div
      className="-mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border bg-card px-3 py-2 text-sm"
      data-testid="signed-in-as"
    >
      <p className="min-w-0 break-all">
        {t.rich("signedInAs", { email, b: (c) => <strong className="font-medium">{c}</strong> })}
      </p>
      <form action={action} method="post">
        <Button type="submit" variant="ghost" size="sm">
          <LogOut aria-hidden="true" />
          {tCommon("signOut")}
        </Button>
      </form>
    </div>
  );
}
