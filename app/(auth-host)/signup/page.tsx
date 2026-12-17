// SPDX-License-Identifier: AGPL-3.0-or-later
import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { getCurrentUser } from "@/services/auth/dal";
import {
  buildPostAuthRedirect,
  customDomainTarget,
} from "@/services/auth/redirects";
import { getApexUrl } from "@/services/fund/server";
import { SignupForm } from "./signup-form";

export default async function SignupPage({
  searchParams,
}: {
  searchParams: Promise<{ return_to?: string }>;
}) {
  const { return_to } = await searchParams;

  // Already signed in (e.g. shared the signup URL between tabs) — bounce
  // through the exchange flow so the target host gets its own cookie.
  const user = await getCurrentUser();
  const destination = await customDomainTarget(return_to);
  if (user && destination && return_to) {
    // The login page asks before handing a session to a custom domain.
    redirect(`/login?return_to=${encodeURIComponent(return_to)}`);
  }
  if (user) {
    redirect(
      await buildPostAuthRedirect({
        userId: user.id,
        email: user.email,
        returnTo: return_to,
      }),
    );
  }

  // There is no sign-up of its own: an account is made by starting a fund at
  // the apex /join door. Invited users arrive with a `return_to` (e.g. a
  // team-invite accept URL); only they get the create-account form.
  if (!return_to) {
    redirect(getApexUrl("/join"));
  }

  const t = await getTranslations("auth.signup");
  const loginHref = return_to
    ? `/login?return_to=${encodeURIComponent(return_to)}`
    : "/login";

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
        {destination && (
          <p className="text-sm font-medium break-words">
            {(await getTranslations("auth.confirm"))("destination", destination)}
          </p>
        )}
      </CardHeader>
      <CardContent>
        <SignupForm returnTo={return_to} />
      </CardContent>
      <CardFooter className="text-sm text-muted-foreground">
        {t("haveAccount")}&nbsp;
        <Link href={loginHref} className="text-foreground underline">
          {t("signIn")}
        </Link>
      </CardFooter>
    </Card>
  );
}
