// SPDX-License-Identifier: AGPL-3.0-or-later
import { getTranslations } from "next-intl/server";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { getApexUrl } from "@/services/fund/server";
import { continueToCustomDomainAction } from "../actions";

// Shown to a signed-in visitor whose destination is a fund's custom domain:
// the session is handed over only by pressing the button (a POST).
export async function ContinueCard({
  email,
  returnTo,
  host,
  fundName,
}: {
  email: string;
  returnTo: string;
  host: string;
  fundName: string;
}) {
  const t = await getTranslations("auth.confirm");

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("continueTitle", { fundName })}</CardTitle>
        <CardDescription className="break-words">
          {t("continueDescription", { fundName, host })}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground break-words">
          {t("signedInAs", { email })}
        </p>
        <form action={continueToCustomDomainAction}>
          <input type="hidden" name="returnTo" value={returnTo} />
          <Button type="submit" className="w-full">
            {t("continueButton")}
          </Button>
        </form>
        <a
          href={getApexUrl("/")}
          className={buttonVariants({ variant: "ghost", className: "w-full" })}
        >
          {t("stayButton")}
        </a>
      </CardContent>
    </Card>
  );
}
