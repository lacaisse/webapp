// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { getTranslations } from "next-intl/server";
import { sendEmail } from "@/services/email/resend";

// Notices to the account holder when the ways into the account change. No
// fund is involved (login passkeys and passwords belong to the person), so
// they go straight through sendEmail like the reset mail. Never throws: a
// mail failure must not undo or fail the change itself.

export type SecurityNotice = "passkeyAdded" | "passkeyRemoved" | "passwordReset";

export async function sendSecurityNotice(
  to: string,
  notice: SecurityNotice,
  values: { passkeys?: number } = {},
): Promise<void> {
  try {
    const t = await getTranslations("auth.security.emails");
    const text = t(`${notice}.text` as never, {
      email: to,
      passkeys: values.passkeys ?? 0,
    } as never);
    await sendEmail({
      to,
      subject: t(`${notice}.subject` as never),
      text,
      html: `<p>${escapeHtml(text).replace(/\n/g, "</p><p>")}</p>`,
    });
  } catch (e) {
    console.error(`[auth] security notice ${notice} not sent:`, e instanceof Error ? e.message : e);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
