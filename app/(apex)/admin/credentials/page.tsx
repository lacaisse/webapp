// SPDX-License-Identifier: AGPL-3.0-or-later
import { getTranslations } from "next-intl/server";

import { requireAdmin } from "@/services/auth/dal";
import { userHasPasskey } from "@/services/auth/passkeys";
import { appCredKeyRoles } from "@/services/crypto/key-roles";
import { reencryptStatusAction } from "@/services/crypto/reencrypt-admin-actions";
import { relayerSweepPreviewAction } from "@/services/safe/relayer-sweep-actions";

import { CredentialsAdmin } from "./credentials-admin";
import { RelayerSweepAdmin } from "./relayer-sweep-admin";

// Platform admin: which key the stored values are on, with a button to move
// them to the primary one (services/crypto/reencrypt.ts), and, while
// SAFE_RELAYER_SWEEP_TO is set, the one-time transfer of the relayer's balance
// (services/safe/relayer-sweep.ts). Variable names, counts, addresses, amounts
// and hashes only.

// A transfer waits for its receipt.
export const maxDuration = 120;

export default async function CredentialsPage() {
  const user = await requireAdmin();
  const [t, hasPasskey, reencrypt, sweep] = await Promise.all([
    getTranslations("admin.credentials"),
    userHasPasskey(user.id),
    reencryptStatusAction(),
    relayerSweepPreviewAction(),
  ]);
  // Presence only: the value stays on the server.
  const secondKeySet = Boolean(process.env.APP_CRED_KEY_PREVIOUS);
  const { primary } = appCredKeyRoles();

  return (
    <div className="space-y-6">
      <CredentialsAdmin
        initial={"ok" in reencrypt ? reencrypt.status : null}
        target={primary}
        secondKeySet={secondKeySet}
        hasPasskey={hasPasskey}
        loadError={"error" in reencrypt ? reencrypt.error : null}
      />
      {"error" in sweep ? (
        <p className="text-sm text-destructive">{t("sweep.unreadable")}</p>
      ) : sweep.configured ? (
        <RelayerSweepAdmin preview={sweep} hasPasskey={hasPasskey} />
      ) : null}
    </div>
  );
}
