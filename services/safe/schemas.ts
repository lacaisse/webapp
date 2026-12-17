// SPDX-License-Identifier: AGPL-3.0-or-later
import { isAddress } from "viem";
import { z } from "zod";

import type { ExtraTokenKey } from "@/services/token/extra-tokens";

// Zod schemas shared by the Safe dialogs (client validation) and the server
// actions in services/safe/admin-actions.ts (re-validation). Messages are
// i18n keys under `fund.safes.errors.*`, resolved by the caller.

// Unicode format characters (category Cf): bidi overrides / isolates
// (U+202A–U+202E, U+2066–U+2069), zero-width space / joiners (U+200B–U+200D),
// soft hyphen, BOM… They are invisible, so a proposer could use them to make a
// label or note read differently from what it says (e.g. reversing an address
// fragment with U+202E). Stripped, then trimmed, before any length check.
const INVISIBLE = /\p{Cf}/gu;

export function stripInvisible(s: string): string {
  return s.replace(INVISIBLE, "").trim();
}

// Free text typed by a proposer: invisible characters stripped and trimmed,
// THEN length-checked (so the cap applies to what is actually shown).
const cleanText = (max: number, message?: string) =>
  z.string().transform(stripInvisible).pipe(z.string().max(max, message));

const NAME = z
  .string()
  .transform(stripInvisible)
  .pipe(
    z
      .string()
      .min(1, "fund.safes.errors.nameRequired")
      .max(60, "fund.safes.errors.nameTooLong"),
  );

// Strict EIP-55: an all-lowercase (or all-uppercase) address is accepted as
// is, a mixed-case one must carry a correct checksum — a pasted address with
// one wrong character is refused instead of silently "corrected" (review S17).
export const ADDRESS = z
  .string()
  .trim()
  .regex(/^0x[a-fA-F0-9]{40}$/, "fund.safes.errors.addressInvalid")
  .refine((v: string): boolean => isAddress(v, { strict: true }), "fund.safes.errors.addressChecksum");

const DECIMAL_AMOUNT = z
  .string()
  .trim()
  .regex(/^\d+(\.\d+)?$/, "fund.safes.errors.amountInvalid")
  .refine((v) => Number(v) > 0, "fund.safes.errors.amountInvalid");

const THRESHOLD = z
  .number()
  .int()
  .min(1, "fund.safes.errors.thresholdInvalid");

// Who holds an external owner's key: a team member (counted as that person
// by the owner rules) or a typed name. Required for every external owner.
const HOLDER_NAME = z
  .string()
  .transform(stripInvisible)
  .pipe(
    z
      .string()
      .min(1, "fund.safes.errors.holderRequired")
      .max(80, "fund.safes.errors.holderNameTooLong"),
  );
export const ExternalOwnerHolderSchema = z.union(
  [z.object({ userId: z.string().min(1) }).strict(), z.object({ name: HOLDER_NAME }).strict()],
  { error: "fund.safes.errors.holderRequired" },
);
export type ExternalOwnerHolder = z.infer<typeof ExternalOwnerHolderSchema>;

// The creator confirmed the address with its holder over another channel.
const ACKNOWLEDGED = z.literal(true, { error: "fund.safes.errors.acknowledgeRequired" });

export const ExternalOwnerSchema = z.object({
  address: ADDRESS,
  label: cleanText(60, "fund.safes.errors.labelTooLong"),
  holder: ExternalOwnerHolderSchema,
  acknowledged: ACKNOWLEDGED,
});

export const CreateSafeSchema = z
  .object({
    name: NAME,
    memberUserIds: z.array(z.string().min(1)).max(20),
    // The signer address of each team owner as the creator reviewed it, by
    // user id: the server refuses when a member's active key is another.
    memberSignerAddresses: z.record(z.string(), ADDRESS),
    externalOwners: z.array(ExternalOwnerSchema).max(20),
    threshold: THRESHOLD,
  })
  .refine((v) => v.memberUserIds.every((id) => Object.hasOwn(v.memberSignerAddresses, id)), {
    message: "fund.safes.errors.passkey_missing",
    path: ["memberUserIds"],
  })
  .refine(
    (v) => v.memberUserIds.length + v.externalOwners.length >= 1,
    { message: "fund.safes.errors.ownersRequired", path: ["threshold"] },
  )
  .refine(
    (v) => v.threshold <= v.memberUserIds.length + v.externalOwners.length,
    { message: "fund.safes.errors.thresholdTooHigh", path: ["threshold"] },
  );
export type CreateSafeInput = z.infer<typeof CreateSafeSchema>;

export const RenameSafeSchema = z.object({ safeId: z.string().min(1), name: NAME });

export const SafeIdSchema = z.object({ safeId: z.string().min(1) });

export const SafeTxIdSchema = z.object({
  safeId: z.string().min(1),
  transactionId: z.string().min(1),
});

// WebAuthn responses from the browser (the @simplewebauthn JSON shapes).
// Only the envelope is checked here; the ceremony verification parses the
// base64url payloads for real (services/safe/passkey-webauthn.ts).
const BASE64URL = z.string().min(1).max(100_000).regex(/^[A-Za-z0-9_-]+$/);
const TRANSPORTS = ["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"] as const;
type Transport = (typeof TRANSPORTS)[number];
// Browsers may report transports we don't know; keep the known ones.
const TRANSPORT_LIST = z
  .array(z.string().max(20))
  .max(10)
  .transform((ts) => ts.filter((t): t is Transport => (TRANSPORTS as readonly string[]).includes(t)));

export const PasskeyRegistrationResponseSchema = z.object({
  id: BASE64URL,
  rawId: BASE64URL,
  type: z.literal("public-key"),
  response: z.object({
    clientDataJSON: BASE64URL,
    attestationObject: BASE64URL,
    transports: TRANSPORT_LIST.optional(),
    publicKeyAlgorithm: z.number().optional(),
    publicKey: BASE64URL.optional(),
    authenticatorData: BASE64URL.optional(),
  }),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
});

export const PasskeyAssertionResponseSchema = z.object({
  id: BASE64URL,
  rawId: BASE64URL,
  type: z.literal("public-key"),
  response: z.object({
    clientDataJSON: BASE64URL,
    authenticatorData: BASE64URL,
    signature: BASE64URL,
    userHandle: BASE64URL.optional(),
  }),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
});

export const StartPasskeyRegistrationSchema = z.object({ replace: z.boolean().default(false) });

export const FinishPasskeyRegistrationSchema = z.object({
  challengeId: z.string().regex(/^[0-9a-f]{32}$/),
  response: PasskeyRegistrationResponseSchema,
});

export const SignWithPasskeySchema = z.object({
  safeId: z.string().min(1),
  transactionId: z.string().min(1),
  response: PasskeyAssertionResponseSchema,
});

// Which of the Safe's balances a transfer moves: the fund token, or one of the
// display tokens the fund shows (services/token/extra-tokens.ts — xDAI is
// "native", a plain value transfer; a fund-registered ERC-20 is
// `custom:<lowercased address>`). Whether the fund actually shows that token
// is checked server-side. Decimal caps are enforced server-side per token (2
// for the fund token: TokenOperation.amount is Decimal(12,2)).
export const TRANSFER_TOKENS = ["fund", "native", "eure"] as const;
export type TransferToken = "fund" | ExtraTokenKey;

const TRANSFER_TOKEN_RE = /^(?:fund|native|eure|custom:0x[0-9a-f]{40})$/;

const TRANSFER_TOKEN = z
  .string()
  .regex(TRANSFER_TOKEN_RE, "fund.safes.errors.tokenNotEnabled")
  .transform((v) => v as TransferToken);

export const ProposeTransferSchema = z.object({
  safeId: z.string().min(1),
  recipient: ADDRESS,
  amount: DECIMAL_AMOUNT,
  token: TRANSFER_TOKEN.default("fund"),
  recipientLabel: cleanText(80).optional(),
  note: cleanText(200, "fund.safes.errors.noteTooLong").optional(),
});
// Input (token optional, defaults to "fund") — what callers pass; the core
// reads `token ?? "fund"`.
export type ProposeTransferInput = Omit<z.input<typeof ProposeTransferSchema>, "token"> & {
  token?: TransferToken;
};

// Owner / threshold changes. A new owner is either a fund member (their
// signing passkey's signer contract) or an external address with its holder
// and the proposer's acknowledgement.
const NewOwnerFields = {
  memberUserId: z.string().min(1).optional(),
  // The member's signer address as the proposer saw it: required with
  // memberUserId, refused by the server when their active key is another.
  memberSignerAddress: ADDRESS.optional(),
  address: ADDRESS.optional(),
  label: cleanText(60, "fund.safes.errors.labelTooLong").optional(),
  holder: ExternalOwnerHolderSchema.optional(),
  acknowledged: ACKNOWLEDGED.optional(),
};
const checkNewOwner = (
  v: {
    memberUserId?: string;
    memberSignerAddress?: string;
    address?: string;
    holder?: ExternalOwnerHolder;
    acknowledged?: true;
  },
  ctx: z.RefinementCtx,
) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (Boolean(v.memberUserId) === Boolean(v.address)) {
    issue("address", "fund.safes.errors.ownerRequired");
    return;
  }
  if (v.memberUserId && !v.memberSignerAddress) {
    issue("memberSignerAddress", "fund.safes.errors.passkey_missing");
    return;
  }
  if (!v.address) return;
  if (!v.holder) issue("holder", "fund.safes.errors.holderRequired");
  if (!v.acknowledged) issue("acknowledged", "fund.safes.errors.acknowledgeRequired");
};

export const OwnerChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ADD_OWNER"), threshold: THRESHOLD, ...NewOwnerFields }).superRefine(checkNewOwner),
  z.object({ kind: z.literal("REMOVE_OWNER"), address: ADDRESS, threshold: THRESHOLD }),
  z.object({ kind: z.literal("SWAP_OWNER"), oldOwner: ADDRESS, ...NewOwnerFields }).superRefine(checkNewOwner),
  z.object({ kind: z.literal("CHANGE_THRESHOLD"), threshold: THRESHOLD }),
]);
export type OwnerChangeInput = z.infer<typeof OwnerChangeSchema>;

export const ProposeOwnerChangeSchema = z.object({
  safeId: z.string().min(1),
  change: OwnerChangeSchema,
  note: cleanText(200, "fund.safes.errors.noteTooLong").optional(),
  // "Change on Gnosis only", chosen after the pair was refused as impossible.
  // The server checks again that it is (proposals.ts proposeOwnerChange).
  gnosisOnly: z.literal(true).optional(),
});
export type ProposeOwnerChangeInput = z.infer<typeof ProposeOwnerChangeSchema>;
