# Passkey-backed Safe owners

Team members own a fund's Safes (standard Safe 1.4.1 on Gnosis, `services/safe/*`) with a
**passkey**: a WebAuthn credential whose P-256 private key is created and kept by the
member's authenticator (Touch ID, Face ID, Windows Hello, a security key, a synced
password manager). La Caisse's server never holds a member key. The Safe owner address is a
small on-chain contract — a `SafeWebAuthnSignerProxy` from the Safe passkey module v0.2.1
(`safe-global/safe-modules`, `modules/passkey`) — that verifies the passkey's signatures
through EIP-1271.

The guide for the people who run a fund is [safe-operations.md](./safe-operations.md). The same accounts on Celo (activation, paired changes) are in [safe-celo.md](./safe-celo.md). This
document also covers what every Safe transaction goes through, passkey-signed or not.

The previous model (one secp256k1 key per fund × member, AES-GCM encrypted in
`FundSigner.privateKeyEnc`, signed server-side) is **legacy**: no new server-held key is ever
created, a stored one only still signs on Safes that list it as a `MEMBER` owner, and every
such Safe shows a guided migration to passkeys.

## Owner kinds

| `FundSafeOwner.kind` | Address | Signs | Row |
| --- | --- | --- | --- |
| `PASSKEY` | the member's signer contract | WebAuthn ceremony in the browser, contract signature | `FundPasskeySigner` (`passkeyId`) |
| `MEMBER` (legacy) | server-held EOA | server-side EIP-712, until migrated | `FundSigner` (`signerId`) |
| `EXTERNAL` | any wallet | Safe{Wallet} | — |

`FundPasskeySigner` holds, per (fund, user): the signer contract `address`, the WebAuthn
`credentialId`, the `rpId` it was registered for (null on rows from before it was recorded:
`APP_DOMAIN` in production, the fund host in dev, `passkey-rp.ts`), the public key coordinates `publicKeyX` / `publicKeyY`, the `verifiers` word
the address was derived with, the signature `counter`, and the credential's
`backupEligible` / `backupState` flags from the last ceremony. One active row (`replacedAt`
null) per (fund, user); a replacement for a lost device supersedes the old one.

Contract owners are **not** configuration drift: `describeSafeConfigDrift` still checks only
singleton, guard, modules and fallback handler.

## Chain pieces (Gnosis, chain 100)

| Piece | Address |
| --- | --- |
| `SafeWebAuthnSignerFactory` | `0x1d31F259eE307358a26dFb23EB365939E8641195` |
| RIP-7212 P-256 precompile | `0x0000000000000000000000000000000000000100` |
| Fallback verifier (`DaimoP256Verifier`) | `0xc2b78104907F722DABAc4C69f826a522B2754De4` |

`verifiers` (the module's `P256.Verifiers`, a `uint176`) = precompile `<< 160 | fallback` =
`0x0100c2b78104907f722dabac4c69f826a522b2754de4` (`passkeyVerifiersFor` in `config.ts`). It
is part of the CREATE2 salt, so it is frozen on the row at registration and never recomputed.

The signer address is **derived offline** from `(x, y, verifiers)`: the CREATE2 address of
the proxy the factory would deploy (`signer-address.ts derivePasskeySignerAddress`), so the
server and a browser get it without an RPC. A stored row whose address or `verifiers` do not
match its key is refused (`passkeySignerRowMismatch`, and `checkPasskeySigner` which also
reads the contract code): when a Safe is created or gains an owner, when the key signs, and
when a failed deployment is retried. The relayer deploys the proxy with `factory.createSigner`
(`deployPasskeySigner`, idempotent). The proxy must exist before a Safe lists it as owner — a
Safe deploys fine with a code-less owner, but the first `checkNSignatures` would then fail
`GS024`.

## Registration ceremony (`passkey-actions.ts`, `passkey-signers.ts`, `passkey-webauthn.ts`)

1. `startSigningPasskeyRegistrationAction` (ADMIN of the fund, step-up gated) mints a
   single-use challenge (a `Verification` row, 5 min) and returns
   `PublicKeyCredentialCreationOptionsJSON`: `rp.id` = `newSigningKeyRpId`: the signing host
   while `SIGNING_HOST` is set (see "Signing host"), else the apex (`APP_DOMAIN`, as the login plugin), user name / display name `Signing key · <fund name> · <email>` so pickers
   tell it apart from the login passkey, a fresh user handle for each registration
   (`signingPasskeyUserHandle`, salted with the challenge id, so creating a new key never
   overwrites the old one on the device), ES256 only,
   `userVerification: required`, `attestation: none`.
2. The browser runs `navigator.credentials.create` (`@simplewebauthn/browser`).
3. `finishSigningPasskeyRegistrationAction` consumes the challenge, verifies the attestation
   (`@simplewebauthn/server`: challenge, origin from configuration (see "Signing host"), rpID, user
   verification), pulls `(x, y)` out of the COSE key, reads the BE / BS flags, derives the
   signer address, writes the `FundPasskeySigner` row (marking the previous active one
   `replacedAt` when the start was a `replace`), then deploys the proxy. A deployment failure
   leaves a retryable row (`deployedAt` null): `ensurePasskeySignerDeployed` finishes it on the
   next use, or the member's card offers "Retry deployment".

Where: the **"Your signing passkey"** card on `/accounts` (register / replace), inline in
the create-Safe form for the current user, and in the migration banner.

## Signing ceremony

The core is `signing-core.ts` and reads no host or fund header: `prepareSigning` and
`submitSignature` take a user id and a transaction id and check for themselves that the user is
an ADMIN of the Safe's fund, the Safe is active, the transaction is pending and it passes
`checkSafeTx`. The caller passes the expected origin, built from `Fund.domain`
(`action-helpers.ts fundExpectedOrigin`); the rpID comes from the key row.

1. `prepareSigningAction` returns the raw fields, the context to decode them and the handle of
   the key to use (`passkeyForSafe`: the active one if the Safe lists it, else a replaced one it
   still lists).
2. The dialog (`components/safe-signing/sign-tx-dialog.tsx`, decision in `decide.ts`) decodes
   the fields, runs the check, computes the `safeTxHash` **itself** and refuses when anything
   differs. `navigator.credentials.get` gets that hash as challenge (base64url, no padding, 43
   characters), `allowCredentials` restricted to that one credential, `userVerification:
   required`.
3. `signTransactionWithPasskeyAction` verifies the assertion against the stored credential
   (challenge, origin, rpID, UV flag, P-256 signature) and records the counter and backup flags.
   A signature is **not** a re-authentication: no step-up proof comes from it.
4. The assertion becomes the module's signature bytes
   (`passkey-signature.ts encodeWebAuthnSignature`):
   `abi.encode(bytes authenticatorData, string clientDataFields, uint256 r, uint256 s)` where
   `clientDataFields` is everything the browser put after `"challenge":"…",` in
   `clientDataJSON` (the contract rebuilds `{"type":"webauthn.get","challenge":"<b64url>",
   <fields>}` and signs over `sha256(authenticatorData ‖ sha256(clientDataJSON))`). `s` is
   normalised to low-s; only the UV flag (0x04) is enforced by the contract.
5. The core (`proposals.ts signTransactionWithPasskey`) asks the signer contract
   `isValidSignature(bytes32, bytes)` by `eth_call` (`relayer.ts verifyContractSignature`) —
   the same EIP-1271 judgement the Safe makes — then stores the row as a **standalone Safe
   contract signature**: static part `r = owner address, s = 65, v = 0`, followed by the
   length-prefixed dynamic part (`contractSignature`). `FundSafeSignature.source = PASSKEY`.
6. `packSignatures` (`safe-tx.ts`) accepts 65-byte static signatures and standalone contract
   signatures together: static parts in ascending owner order, every dynamic part appended
   after all static parts with `s` rewritten to its final offset. `tryExecute` packs mixed
   sets this way; Safe's queue service receives the standalone form (it derives
   `CONTRACT_SIGNATURE` from `v = 0`), and sync imports contract confirmations after the
   owner contract accepted them.

A **proposal by a passkey owner is stored unsigned** (`awaitingSignature: true`); the dialog
runs the signing ceremony right after, so one click proposes and signs. A dismissed prompt
leaves a valid unsigned proposal the member signs from the pending list (or withdraws). The
Mirror to Safe's queue service happens with the first signature.

## Signing host (`SIGNING_HOST`)

Off until `SIGNING_HOST` is set (name, DNS and what the host serves:
[container.md](./container.md#signing-host)). Registration and signing then move to that one
host: script on a fund host, the auth host or a custom domain cannot use a key registered
there, and the app refuses an assertion made elsewhere with an older key (rpId = the apex) by
its origin. An older key has the protection of the signing host only once it has been
replaced and the owner change has been executed on each Safe; until then it stays bound to
the apex, not to the signing host. The Signers tab marks such owners "older key" (`isOlderKey`,
`app/(fund)/accounts/safes/data.ts`) while the host is on.

**Without it** nothing changes: keys are registered for the apex (`signingPasskeyRpId`) and
used on the fund's own host.

**With it:**

- A **new key** gets the signing host as `FundPasskeySigner.rpId` (`newSigningKeyRpId`) and
  works on that exact name only.
- An **old key** (rpId = the apex, or null) is valid on the signing host too, because a
  WebAuthn rpId covers its subdomains (`rpIdCoversHost`). It no longer signs on the fund
  hosts: their pages link to the signing host (`SigningLinksProvider`,
  `app/(fund)/accounts/safes/signing-host.tsx`).
- The **expected origin** is never read from a request. The signing host passes
  `signingHostOrigin()` (built from `SIGNING_HOST`), the fund pages `fundExpectedOrigin`
  (built from `Fund.domain`). While the host is on, the core accepts only the signing origin.
- `signingKeyPlace` (`passkey-rp.ts`) judges a key against the place:

| Case | Answer |
| --- | --- |
| host on, caller is a fund page | `signing_moved`: the action returns `signingUrl` and the page follows it (`followSigningMoved`: only to the known signing origin, only a `/t/<id>` or `/key/<id>` path) |
| host on, caller is the signing host, rpId covers it | signs |
| host on, rpId does not cover it | `signing_key_elsewhere` |
| host off, key of the signing host | `signing_key_elsewhere`: it cannot sign anywhere until the host is back |

**The pages** (`app/(sign-host)/signing/**`; the path allowlist is
`services/host/signing-paths.ts`, the CSP is `signingPolicy` in `lib/csp.ts`):

- `/t/<transactionId>` shows the transaction from its raw fields. The browser decodes and
  hashes them and signs only the hash it computed (`decideSigning`). Full addresses, amounts,
  Safe, network, nonce and hashes are shown.
- `/key/<fundId>` registers or replaces the user's key, with step-up and a quorum warning.
- They show **no typed text**: no fund or Safe name, note, recipient or owner label. Token
  names come only from a pinned list (`pinnedTokenSymbol` in
  `components/safe-signing/tx-facts.tsx`: EURe, WXDAI, BREAD and the native coin, matched by
  contract address). Any other token shows "unknown token" and its address (`pinnedTokens`).
  The quorum warning lists Safes by address.
- A missing transaction and one the user may not see get the same answer.

**Celo** ([safe-celo.md](./safe-celo.md#the-signing-host)). Every Celo signature goes through
the same rule:

- A **paired change** is shown on the fund page as one row per network, each a link to its own
  `/t/<id>` (`pair-sign.tsx`; no local ceremony, nothing opens by itself). After one side is
  signed there, the done state links to the other side ("Sign on Celo too" / "on Gnosis") only
  when the server's own `load()` accepts it for the same user (`signing-core.ts::nextPairSide`).
- The **activation approval** of an `ACTIVATING` Celo row is signed at `/t/<activation tx>`:
  the core hands that transaction to `activation.ts` (`prepareActivationSigningOnHost`,
  `approveActivationOnHost`). The fund panel's two passkey actions answer `signing_moved`, and
  the activation core applies `signingKeyPlace` itself (`key-place.ts`).
- The page names the network (Celo, 42220), CELO as its native coin and celoscan. No Celo
  token is pinned: any ERC-20 there shows as "unknown token" with its address.
- Quorum warnings name the network next to each address (`QuorumRisk.chainId`).

**Moving an old key.** An apex key keeps signing on the signing host, but it has the
protection of that host only once it has been moved and the swap has been executed (see
above). On `/key/<fundId>` an older key that still works offers two ways: "Move to a key for
this address" and "Replace a lost key". Both register a new key for the signing host and close
the old row (`replacedAt`). The old key stays an owner of each Safe, and keeps signing there,
until the owner swap executes, so in a move it can sign its own swap. Per Safe, an owner then
proposes the swap to the new key and the owners sign it (see "Recovery rules"). The server
rule is the same for both: when the old key counted out would leave a Safe below its threshold
(`replace_below_quorum`), the start needs `acknowledgeQuorum`, which the page sends only after
an explicit confirmation (a calm note for a move, the warning for a lost key).

## Checking what a transaction does

`verify/decode.ts` turns the raw fields (`to`, `value`, `data`, `operation`, `nonce`) into
calls and `verify/check.ts checkSafeTx` compares them with the stored hash, the kind, the
summary and a context (token decimals, CoW orders: `verify/context.ts`). Both modules are
isomorphic. Each kind has exactly one expected shape; an unknown call or kind fails.

| When | On failure |
| --- | --- |
| propose, before the row is written | nothing stored |
| sign (both kinds of signer) | no signature stored |
| before sending, on the row re-read under the `EXECUTING` claim | not sent, row stays `PENDING` |
| sync, before mirroring or importing confirmations | neither happens |
| browser: the Safe page's cards, the signing dialog | no Sign button |

A blocked transaction can still be rejected (an empty transaction at the same nonce) or
withdrawn. Errors the engine keeps on the row (`errorMessage`): `tx_mismatch: <reason>`
(reasons: `hash`, `operation`, `unknown_call`, `kind`, `recipient`, `amount`, `token`, `owner`,
`threshold`, `order`), `check_unavailable: …` (an RPC or database read failed: not a verdict,
tried again) and `tx_service: …` (mirror refused). `tryExecute` answers a `reason` of
`threshold`, `relayer_not_configured`, `not_pending`, `config`, `mismatch`, `unavailable` or
`nonce`. `config` = the live singleton / guard / modules / fallback handler differ from a
standard Safe.

**Adding a transaction kind**: the `FundSafeTxKind` enum and `SafeTxSummary` (`types.ts`), a
rule in `RULES` (`verify/check.ts`); for a new call also `verify/decode.ts`, `DecodedCall`
(`verify/types.ts`), `components/safe-signing/tx-facts.tsx` and the call text in `alerts.ts`;
`TxContext` only when the rule needs new data; then the kind's list, icon and messages under
`app/(fund)/accounts/safes/`.

## Address proof

A Safe's address is a hash of the setup it was created with: owners, threshold, salt and the
proxy code. `FundSafe.setupOwners` / `setupThreshold` keep that setup and
`services/safe/safe-address.ts` recomputes the address offline. That only shows the row is
consistent with itself, so the server also keeps a seal, `FundSafe.addressSeal`
(`services/safe/address-seal*.ts`): an HMAC under a key derived from `APP_CRED_KEY` (HKDF, its
own label) over a versioned encoding of Safe id, fund id, chain, address and the setup (or no
setup). It is written at activation from what was deployed and read back, or when someone
confirms an older Safe's address. The key rotation re-seals it.

- `proven`: a valid seal, and the recorded setup gives the address. The address is offered for
  copying, with the deposit note. It covers what was deployed or confirmed, not later owner
  changes.
- `differs`: a seal that does not match the row (rewritten, or copied from another Safe), or a
  setup that gives another address. Red notice, no address to deposit to, not offered as fee
  account; proposing, signing and execution are refused (`address_mismatch`) and the owners
  get a mail.
- `unproven`: no seal (Safes from before it, or a removed seal), or no key to check it. Amber
  notice: the address is shown without copy button or deposit note; nobody should deposit until
  an owner has compared it with the address noted at creation, or with the one another owner
  reads out from their own Safe{Wallet} opened directly (not through the page's link, which is
  built from the address in question). Nothing is blocked. Sync mails once per Safe and address
  (the lowercased address is in the ref, so a changed address mails again; the mail names the
  address and carries no Safe{Wallet} link). An owner of the Safe or a fund OWNER confirms with "I compared this
  address" (`address-confirm.ts`, step-up): the server re-reads owners, threshold and
  configuration from chain, refuses a drift (`config_drift`), writes the seal and mails the
  owners.

## New Safes are passkey-only for members

`createSafe` resolves each selected member to their active, deployed signing passkey
(`passkey_missing` otherwise) and lists the signer contracts as `PASSKEY` owners. The
create form disables members without one and lets the current user register inline. Adding a
team member as owner (`ADD_OWNER` / `SWAP_OWNER` with `memberUserId`) means their passkey
signer too. `getOrCreateFundSigner` no longer exists: nothing can create a server-held key.

## Recovery rules (`owner-rules.ts`)

A passkey lives on one person's device. Whenever a Safe has a team owner (passkey or legacy
server key):

- **spare owner**: owners ≥ threshold + 1 — if a member loses their device, the others must
  still reach the threshold and be able to swap in a new key (an owner change that itself
  needs the threshold);
- **one person**: threshold > the number of owners one person holds (their passkey plus any
  legacy key mid-migration) — one person's keys alone never meet the threshold.

So the smallest passkey-only Safe is 2-of-3. A new Safe must comply (`createSafe`). An owner /
threshold change on an existing Safe is judged by its result **against the current set**
(`checkOwnerChange`): a compliant result passes; a non-compliant one passes only when it is no
further from the rules than today — the custody rule (one person's keys meet the threshold)
outranks the recovery rule (no spare owner). So a legacy 1-of-1 server-key Safe may still swap
its key for a passkey, add an owner, or raise its threshold, and a 2-of-2 may migrate; dropping
a 2-of-2 to 1-of-2 is refused (`rules_spare_owner` / `rules_one_person`). The dialogs show the
rule live. All-external Safes are left to their owners' judgement. Owner chips show **Backed
up** / **Device-only** from the credential's BS flag.

## Owners, recipients and creation

- An external owner has a **holder**: a team member or a typed name (required by the forms,
  with an acknowledgement that the address was checked; older rows have none). The rules above
  count it as that person.
- A new external owner may not be the zero or sentinel address, the Safe, the relayer, any La
  Caisse Safe, or a contract (an EIP-7702 delegated wallet is fine). A transfer may not go to
  the zero address, the Safe, the sent token's contract or the fund token's contract.
- At most 5 Safe creations per fund per 24 h. After deployment the owners and threshold are
  read back from chain; a difference, or a failed read, leaves the Safe `FAILED`.
- `retrySafeDeployment` is for an owner or the creator, `retryExecution` for an owner. Both
  take the acting `userId`: the core skips the check without it.

## Alerts

`alerts.ts notifySafe` (never throws, runs after the response) writes one `SAFE_ALERT` email
row per recipient: the fund's OWNERs plus the team members who own the Safe or hold one of its
external keys (for key events, the key's holder). Events: `safe_created`, `proposed`, `signed`,
`executed`, `owners_changed`, `key_registered`, `key_replaced`, `config_drift`. The
idempotency key keeps one mail per event, state and recipient. Transaction facts in the mail
are decoded from the raw fields; when they cannot be confirmed the mail says so.

## Safe{Wallet} and sync

A Safe is mirrored to Safe's queue service only when it has an external owner (and the
service is enabled for the chain): external owners sign in Safe{Wallet} and sync imports their
confirmations. Transactions **created** in Safe{Wallet} are not imported: La Caisse never
shows or executes them, and a row whose nonce they used becomes `SUPERSEDED`. A `FAILED` row
that carries a signature keeps its nonce.

## Conversions

`services/convert/price.ts` prices a CoW leg from Chainlink EUR/USD on Gnosis (1 WXDAI =
1 USD). The server refuses an order whose minimum is below 95 % of that value
(`price_refused`), and refuses when the round is older than 36 h (the feed updates daily),
unreadable or out of range. It is enforced when a conversion starts, when the signed order
comes back from the browser and when a pre-signature is proposed again. One open conversion
per Safe and token sold (`conversion_open`, re-checked under an advisory lock). Before the
pre-signature the stored order is re-read and re-hashed, and must pay the Safe.

## Migration of server-held owners (`migration.ts`, `migration-state.ts`)

Every ACTIVE Safe that still lists a `MEMBER` owner (or a `PASSKEY` owner whose credential was
replaced) shows a persistent **"Move to passkeys"** banner with one row per such owner and
its step:

| step | meaning | who acts |
| --- | --- | --- |
| `register` | the member has no active passkey for this fund | the member ("Create my passkey") |
| `deploy` | passkey registered, signer contract not on chain | the member ("Deploy my owner contract") |
| `propose` | ready | any owner ("Propose swap" → `swapOwner(old → passkey)`) |
| `signing` / `executing` / `failed` | the swap is an ordinary proposal | the other owners sign it; the legacy key may co-sign |

The swap's summary carries `migration: "server_key"` (or `"replaced_passkey"`), so the
history reads "Move X's key to their passkey". Nothing in this path touches a Safe on its
own: it only proposes.

After the swap executes and sync confirms the new owner set, `retireServerKeys` (run by
every sync of the fund) sets `FundSigner.retiredAt` for a key a migration swap moved away,
and **erases the ciphertext** (`privateKeyEnc` null, `keyDeletedAt`) once that retired key is
listed as a current owner by no Safe of the fund at all — archived Safes included, since an
unarchived Safe would need it again (and shows the banner when it comes back). A key that was
never migrated keeps its ciphertext. The row stays so signature history keeps pointing at a
person; `signSafeTxWithSigner` refuses an erased key (`server_key_retired`).

**Lost device**: "Replace (lost device)" on the signing-passkey card registers a successor and
marks the old row `replacedAt`; every Safe the old address owns shows the banner with a
`replaced_passkey` row, swapped like a migration. Nothing is destroyed: until that swap
executes the replaced key **keeps signing** on that Safe (the swap included). When the
replacement would leave a Safe with fewer usable keys than its threshold, the dialog lists
those Safes and asks for an acknowledgement (`replace_below_quorum`). A further replacement is
refused while a previous one still owns an unarchived Safe (`passkey_replace_pending`) and
beyond three registrations a day (`passkey_rate_limited`) — every registration deploys a
contract on the relayer's gas.

**Step-up** (list in AGENTS.md "Step-up"): a passkey owner is not asked to re-authenticate
before proposing a transfer, rejection or conversion step (the proposal is unsigned and the
proposer can withdraw it); legacy server-key proposers are, and every owner change is gated. A caller
handles `reauth_required` with `useStepUp`. **Mirror failures**: when the queue service
refuses a proposal or a confirmation, the note is kept on the row (`errorMessage` with prefix
`tx_service:`) and shown on the pending card; sync clears it once the service holds the
transaction with our signatures.
Mirror rules for operators: each signature goes in its own request; a proposal or a
confirmation the service already has counts as done; a failure stays on the row with the
`tx_service:` prefix and is retried on every sync; when the pending list cannot be read, that
Safe's mirror step is skipped for the pass. `SAFE_QUEUE_SERVICE_URL` overrides the service base.

## Tests

- `passkey-signature.test.ts`: the module encoding against a vector the real factory on
  Gnosis accepted (`isValidSignatureForSigner` → `0x1626ba7e`, block 49068533), client-data
  parsing, DER → (r, s) with low-s, flags, contract-signature wrapping / parsing.
- `signer-address.test.ts`, `verify/*.test.ts`, `signing-core.test.ts`: the derivation, the
  decoder and checker, the signing core.
- `safe-tx.test.ts`: packing of mixed ECDSA + contract sets.
- `owner-rules.test.ts`, `migration-state.test.ts`: the rules and the state machine.
- `proposals.test.ts`: create-flow refusal of server-key owners, passkey-only creation,
  unsigned passkey proposals, contract-signature signing, crossed paths, migration summary.
- `sync.test.ts`: passkey owners found on chain, contract confirmations imported only when
  the owner contract accepts them, retirement + erasure of legacy keys.
- Bench: `scripts/safe-passkeys-bench.mjs` (playwright-core on the installed Chrome, CDP
  virtual authenticator) — see the bench note in the PR.

## Bench note — 2026-11-02 (Gnosis, bench fund `caisse-test`, relayer `0xf5c1…35D6`)

Run with `scripts/safe-passkeys-bench.mjs` against the local bench database (Chrome's
virtual authenticator, `protocol ctap2 / transport internal / UV`), every relayer transaction
on Gnosis for real. Kevin's prod Safe was never touched.

Exercised on chain:

| Step | Result |
| --- | --- |
| Signer contract deployed per member (`createSigner`) | `0xddd5bd43…8383` (Safes Admin, signer `0x00eF…34DD`), `0x02f14f22…9c48` (Second Admin, `0x9AB9…3786`), `0x0e54d326…06cc` (Test Owner, `0x7898…fb1D`); each address re-derived through `getSigner` and found with code |
| Passkey-only Safe created (3 PASSKEY owners, 2-of-3) | `0xaD6c647C1D947E4e28794daC3707329c0977a7a5`, deploy tx `0xc43dcc09…47d6` |
| Add-owner proposed by a passkey owner (stored unsigned, then signed in the same flow) and co-signed by a second passkey | executed by the relayer, tx `0x83b348e4…a881`; both signatures are 417-byte contract signatures (`PASSKEY`); the Safe now lists the external owner |
| Migration swap of a server key to its member's passkey (proposed + co-signed with server keys) | `0xf7e7aa1c…c5b0` (nonce 4, `migration: server_key`); sync turned the owner row into `PASSKEY`, the `FundSigner` got `retiredAt` and its ciphertext erased |
| Second migration swap proposed with a server key and co-signed by the migrated member's **passkey** (mixed ECDSA + contract set in one `execTransaction`) | `0x08d15701…764f` (nonce 5); second `FundSigner` retired + erased |
| Known-answer vector (unit test) | `isValidSignatureForSigner` on the factory answered `0x1626ba7e` at block 49068533 |
| Mirror with a contract signature (earlier Transaction Service route; the queue service route is not exercised live yet) (review follow-up, `--mirror`): threshold change 2 → 3 proposed by a passkey owner on the Safe that now has an external owner, confirmed by a second passkey | the service listed the proposal with sender = the signer contract and a `CONTRACT_SIGNATURE` confirmation (417 bytes), then the second one; executed `0x8ade302b…7a69` (safeTxHash `0x3a8e3921…5970`), shown executed on the service with both confirmations |

Earlier attempts of the same run left two discarded artefacts on chain (signer proxies
`0xc704…df5a`, `0xCe7d…5B5d`, `0x5239…2FcE` and Safe `0xC4F1…40Ae`, deploy `0x3144e275…ac04`):
the virtual authenticators were re-created between runs, so those credentials can no longer
answer. The script now exports / re-imports the authenticator state.

Not exercised:

- The import of a contract confirmation made in Safe{Wallet} (unit-tested only; mirroring
  our own contract signatures to the service is covered above).
- A synced ("backed up") passkey: the virtual authenticator reports device-only, so the
  "Backed up" chip was only seen in its device-only state.
- The lost-device replacement flow end to end (state machine and rules unit-tested; the
  banner's `replaced_passkey` rows share the swap path that ran).
- A token transfer signed by passkeys (the Safes hold no funds; the owner change exercised
  the same `execTransaction` path).
- Real platform authenticators (Touch ID / iCloud Keychain, Android, security keys) and
  production RP id `lacaisse.eu`; in dev the RP id is the fund host (`passkey-rp.ts`).
