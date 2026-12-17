// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import Link from "next/link";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { VerifyAccountForm } from "./verify-form";

// Where verification emails lead. Opening the page changes nothing: the
// button posts the token. The token is in the URL, so no Referer leaves.
export const metadata: Metadata = { referrer: "no-referrer" };

export default async function VerifyAccountPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; callbackURL?: string }>;
}) {
  const { token, callbackURL } = await searchParams;
  const t = await getTranslations("auth.confirm");

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("verifyTitle")}</CardTitle>
        <CardDescription>{t("verifyDescription")}</CardDescription>
      </CardHeader>
      <CardContent>
        <VerifyAccountForm token={token ?? ""} callbackURL={callbackURL} />
      </CardContent>
      <CardFooter className="text-sm text-muted-foreground">
        <Link href="/login" className="text-foreground underline">
          {t("backToLogin")}
        </Link>
      </CardFooter>
    </Card>
  );
}
