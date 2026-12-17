// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { requireUser } from "@/services/auth/dal";
import { userHasPasskey } from "@/services/auth/passkeys";
import { isSigningPathId, signingHost, signingUrl } from "@/services/host/signing";
import { keyRegistrationContext, type KeyRegistrationContext } from "@/services/safe/signing-core";
import { isSafeError } from "@/services/safe/types";

import { SignedInAs } from "../../_components/signed-in-as";
import { StatePanel } from "../../_components/state-panel";
import { KeyRegistration } from "./key-registration";
import type { KeyPageContext } from "./model";

// `/key/<fundId>` on the signing host: register or replace the user's
// signing key for one fund. Login is the normal handoff; the fund comes from
// the path and the core checks the ADMIN / OWNER membership (the same answer
// as a missing fund otherwise). The fund's name is not passed on.
export default async function SigningKeyPage({ params }: { params: Promise<{ fundId: string }> }) {
  const { fundId } = await params;
  const user = await requireUser();
  const host = signingHost();
  if (!host || !isSigningPathId(fundId)) notFound();

  const account = <SignedInAs email={user.email} returnTo={signingUrl(`/key/${fundId}`)} />;
  let loaded: KeyRegistrationContext | null = null;
  let failed = false;
  try {
    loaded = await keyRegistrationContext({ userId: user.id, fundId });
  } catch (e) {
    if (!isSafeError(e)) {
      console.error("[signing] key context failed", e);
      failed = true;
    }
  }
  if (failed) {
    const t = await getTranslations("signing.common");
    return (
      <>
        {account}
        <StatePanel tone="error" title={t("errorTitle")} testId="key-error">
          <p>{t("reload")}</p>
        </StatePanel>
      </>
    );
  }
  if (!loaded) {
    const t = await getTranslations("signing.key.notFound");
    return (
      <>
        {account}
        <StatePanel tone="error" title={t("title")} testId="key-not-found">
          <p>{t("body")}</p>
        </StatePanel>
      </>
    );
  }

  const ctx: KeyPageContext = {
    fundId: loaded.fundId,
    fundDomain: loaded.fundDomain,
    host,
    activeKey: loaded.activeKey
      ? {
          address: loaded.activeKey.address,
          rpId: loaded.activeKey.rpId,
          usableHere: loaded.activeKey.usableHere,
          deployed: loaded.activeKey.deployed,
          createdAt: loaded.activeKey.createdAt,
        }
      : null,
    backUrl: loaded.backUrl,
  };
  return (
    <>
      {account}
      <KeyRegistration ctx={ctx} hasPasskey={await userHasPasskey(user.id)} />
    </>
  );
}
