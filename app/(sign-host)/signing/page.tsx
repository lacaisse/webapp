// SPDX-License-Identifier: AGPL-3.0-or-later
import { getTranslations } from "next-intl/server";

// `/` on the signing host: what this site is for. Nothing to do here by
// itself; people arrive on `/t/<id>` or `/key/<fundId>` from their fund.
export default async function SigningHome() {
  const t = await getTranslations("signing.home");
  return (
    <section className="space-y-3">
      <h1 className="font-display text-2xl font-semibold">{t("title")}</h1>
      <p>{t("body")}</p>
      <p className="text-muted-foreground">{t("howTo")}</p>
    </section>
  );
}
