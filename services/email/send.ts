// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { Lettermint, ValidationError } from "lettermint";

// Direct transactional sends (fund invites, welcome flow, etc.). Auth emails
// — e.g. password reset — are sent by us too: Better Auth callbacks in
// services/auth/better-auth.ts (sendResetPassword) call sendEmail() here.
// There's no external SMTP layer; every send flows through this module, the
// only one that knows the email provider (Lettermint).

function getFromAddress(): string {
  const from = process.env.EMAIL_FROM;
  if (!from) {
    throw new Error("EMAIL_FROM is not set (e.g. \"La Caisse <noreply@lacaisse.eu>\")");
  }
  return from;
}

export type SendEmailInput = {
  to: string | string[];
  subject: string;
  /** Plain text body. At least one of `text` or `html` must be provided. */
  text?: string;
  /** HTML body. At least one of `text` or `html` must be provided. */
  html?: string;
  /** Optional reply-to address; defaults to the from address. */
  replyTo?: string;
  /**
   * Optional From override (e.g. a per-fund sender, see formatSender). Falls
   * back to the platform EMAIL_FROM when omitted. Caller is responsible for a
   * verified domain — the provider rejects unverified senders.
   */
  from?: string;
};

type Message = SendEmailInput & { from: string };

/**
 * Send a transactional email. Returns the provider's message ID.
 *
 * Throws on provider errors so callers can decide whether to surface
 * them or silently log + continue (e.g. invite sends that shouldn't block
 * the create-user response).
 */
export async function sendEmail(input: SendEmailInput): Promise<{ id: string }> {
  if (!input.text && !input.html) {
    throw new Error("sendEmail requires `text` or `html`");
  }
  const lettermintToken = process.env.LETTERMINT_API_TOKEN?.trim();
  if (lettermintToken) {
    return sendWithLettermint(lettermintToken, {
      ...input,
      from: input.from ?? getFromAddress(),
    });
  }
  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) {
    throw new Error("LETTERMINT_API_TOKEN is not set");
  }
  return sendWithResend(resendKey, {
    ...input,
    from: input.from ?? getFromAddress(),
  });
}

// Lettermint refuses an email with a body shorter than this.
const LETTERMINT_MIN_BODY = 3;

const usableBody = (body: string | undefined): string | undefined =>
  body && body.trim().length >= LETTERMINT_MIN_BODY ? body : undefined;

async function sendWithLettermint(
  sendingToken: string,
  message: Message,
): Promise<{ id: string }> {
  // A template without words (only an image or a button) has an empty text
  // part: the email goes out with the other body alone.
  const text = usableBody(message.text);
  const html = usableBody(message.html);
  if (!text && !html) {
    throw new Error(
      `Lettermint needs a \`text\` or \`html\` of at least ${LETTERMINT_MIN_BODY} characters`,
    );
  }
  let id: string | undefined;
  try {
    const lettermint = new Lettermint({
      sendingToken,
      baseUrl: process.env.LETTERMINT_BASE_URL || undefined,
    });
    const result = await lettermint.emails.send({
      from: message.from,
      to: [message.to].flat(),
      subject: message.subject,
      text,
      html,
      reply_to: message.replyTo ? [message.replyTo] : undefined,
    });
    id = result?.message_id;
  } catch (e) {
    throw new Error(`Lettermint error: ${describeLettermintError(e)}`);
  }
  if (!id) {
    throw new Error("Lettermint returned no message ID");
  }
  return { id };
}

/** The SDK's message (it never holds the token), with the field errors it leaves out. */
function describeLettermintError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (!(e instanceof ValidationError) || !e.errors) return message;
  const details = Object.values(e.errors)
    .flat()
    .filter((detail) => !message.includes(detail));
  return [message, ...details].join(" ");
}

// Temporary: used while LETTERMINT_API_TOKEN is unset; removed once Lettermint is confirmed in production.
async function sendWithResend(
  apiKey: string,
  message: Message,
): Promise<{ id: string }> {
  const baseUrl = process.env.RESEND_BASE_URL || "https://api.resend.com";
  let response: Response;
  let body: { id?: string; message?: string } | null;
  try {
    response = await fetch(`${baseUrl}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: message.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
        reply_to: message.replyTo,
      }),
    });
    const raw = await response.text();
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
  } catch {
    throw new Error("Resend error: Unable to fetch data. The request could not be resolved.");
  }
  if (!response.ok) {
    throw new Error(
      `Resend error: ${body?.message ?? "Internal server error. We are unable to process your request right now, please try again later."}`,
    );
  }
  if (!body?.id) {
    throw new Error(body?.message ? `Resend error: ${body.message}` : "Resend returned no data");
  }
  return { id: body.id };
}
