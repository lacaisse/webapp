// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { requireUser } from "@/services/auth/dal";
import { isSigningPathId, signingUrl } from "@/services/host/signing";
import { prepareSigning, signingHostOrigin } from "@/services/safe/signing-core";
import { isSafeError } from "@/services/safe/types";

import { SignedInAs } from "../../_components/signed-in-as";
import { keyEmailsFor } from "./key-emails";
import { emailsInTx, type HostTx, type KeyEmails } from "./model";
import { TxSigning, type TxInitial } from "./tx-signing";

// `/t/<transactionId>` on the signing host. Login is the normal handoff
// (requireUser sends to the auth host and back to this path). The server
// loads and checks the transaction (signing-core.ts); the browser decodes and
// hashes it again and signs only what it computed (tx-signing.tsx).
export default async function SignTransactionPage({ params }: { params: Promise<{ transactionId: string }> }) {
  const { transactionId } = await params;
  const user = await requireUser();
  const origin = signingHostOrigin();
  if (!origin || !isSigningPathId(transactionId)) notFound();

  let initial: TxInitial;
  let emails: KeyEmails = {};
  try {
    const tx = await prepareSigning({ userId: user.id, transactionId, expectedOrigin: origin });
    const shown: HostTx = {
      transactionId: tx.transactionId,
      raw: tx.raw,
      safeTxHash: tx.safeTxHash,
      kind: tx.kind,
      summary: tx.summary,
      ctx: tx.ctx,
      currentThreshold: tx.currentThreshold,
      key: tx.key,
      fundDomain: tx.fundDomain,
      backUrl: tx.backUrl,
    };
    initial = { ok: true, tx: shown };
    // Only the addresses this transaction names reach the browser.
    emails = emailsInTx(tx.raw, await keyEmailsFor(tx.fundId, tx.raw.chainId).catch(() => ({})));
  } catch (e) {
    if (!isSafeError(e)) console.error("[signing] prepare failed", e);
    const t = await getTranslations("fund.safes.errors");
    const code = isSafeError(e) ? e.code : "unknown";
    initial = { ok: false, code, message: t(code as never) };
  }

  return (
    <>
      <SignedInAs email={user.email} returnTo={signingUrl(`/t/${transactionId}`)} />
      <TxSigning transactionId={transactionId} initial={initial} emails={emails} />
    </>
  );
}
