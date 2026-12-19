# Safe accounts on Celo

An account (Safe) of a fund can also exist on Celo (chain 42220), at **the same address** as on
Gnosis. This is the extra chain of [safe-passkeys.md](./safe-passkeys.md); everything there still
holds on both chains. The fund token, cards, mints, payouts and conversions stay on Gnosis. Code:
`services/safe/{activation,activation-relayer,activation-rule,activation-actions,storage-root,key-hold,paired}.ts`,
`services/fund/celo-settings-actions.ts`. Running it: [container.md](./container.md), "Celo for Safe accounts".

## Why the founding signers

A Safe's address is the CREATE2 address of its proxy: it depends on the owners and threshold it was
**created** with and on the salt nonce (`safe-address.ts`, `safeAddressFor`), not on today's
signers. To get the same address on Celo the proxy must be created there with the founding setup
(`FundSafe.setupOwners`, `setupThreshold`, `saltNonce`), and one transaction at nonce 0 (a
`MATCH_OWNERS` update) then turns the founders into today's signers. The founders must sign it, so
activation needs enough of them: a lost, departed or erased key, or an external owner, cannot. Too
few left gives `founders_unavailable`, a setup that cannot be proven `founding_unknown`, one that
gives another address `address_mismatch`; nothing is sent. If today's signers equal the founders it
is "one click" and needs no approval.

## The address seal

A recorded setup proves only that the row is consistent: someone who can write the database can
write an address and a setup that fit. What ties a row to the Safe La Caisse deployed, or one an
owner confirmed, is lc2's **server seal** (`address-seal.ts`, `FundSafe.addressSeal`, an HMAC under
a key derived from `APP_CRED_KEY` over the row's id, fund, **chain id**, address and setup).
`safeAddressProof` gives `proven` (valid seal), `differs` (a seal or setup that does not match) or
`unproven` (no seal, or no key to check it).

- **The Gnosis account must be `proven`** to start, approve or send an activation
  (`requireGnosisAddressProven`). `differs` is `address_mismatch`; `unproven` is
  `address_unconfirmed`: no row is written, nothing is sent, and the Celo panel shows it as its own
  state ("unconfirmed") with a link to the address notice on the Gnosis page, where an owner of the
  Safe or a fund OWNER confirms it once (lc2's dialog, step-up, live chain read). A batch we already
  sent and that is mined is still finished: our own broadcast is the proof.
- **The Celo row gets its own seal** when it becomes `ACTIVE`, in the same transaction
  (`sealCeloAddress` in `finish`): its own id, chain 42220, the address and the founding setup
  that, with the pinned proxy code, gives that address on Celo (checked again before sealing).
  An `ACTIVATING` or `DEPLOYING` row has none and nothing treats it as proven. A Gnosis seal never
  counts on a Celo row (other id and chain id). Without the sealing key the row still becomes
  `ACTIVE`, unproven, as on Gnosis.
- **An `ACTIVE` Celo row gets lc2's checks** like any Safe: proposing, signing and execution refuse
  `differs` (`address_mismatch`), sync mails a missing seal once and a wrong one as drift, the page
  offers copy and the deposit note only for `proven`. Its seal is confirmed with the same dialog on
  the Celo page, read on Celo, but only once the Gnosis account is proven and at the same address
  (`address-confirm.ts`); before that the notice links to the Gnosis page.
- **Key rotation** re-seals Celo rows like every sealed row (`scripts/lib/app-cred-rotation-db.ts`).
- A setup found by the search (below) is stored only on a row without a seal: the seal covers the
  setup, so writing one under it would make the address differ.

## Data model

- The Celo account is a **second `FundSafe` row** (`chainId` 42220) that copies the Gnosis row's
  name, `saltNonce`, `address`, `setupOwners` and `setupThreshold`, and points to it with
  `primarySafeId` (Celo row only; cascade). Unique: `[fundId, chainId, address]` and
  `[primarySafeId, chainId]`. Lists show primary rows only (`primarySafeId: null`).
- Status of a Celo row: `ACTIVATING` (waiting for founders' approvals, or released after a
  failure; `errorMessage` holds a Safe error code only), `DEPLOYING` (claimed; the signed batch's
  hash is stored in `deployTxHash` first), `ACTIVE` (proven ours; only then does it have owner
  rows). `FAILED` is not used on Celo rows.
- `FundSafeTransaction.kind` `MATCH_OWNERS`: the activation update (nonce 0, no
  `summary.purpose`) or a later match (`summary.purpose: "match"`).
  `FundSafeTransaction.pairId` links the two halves of a paired change.
- `Fund.celoEnabledAt`: Celo is on for the fund (null = off). `FundSafe.activationBroadcasts`:
  sends used by an activation, counted on the Gnosis row. `FundPasskeySigner.lostAt`: a passkey
  marked lost cannot be a founder approval.
- `FundDisplayToken.chainId` (default 100): an account's tokens are looked up by the Safe's own
  chain; unique `[fundId, chainId, address]`.

## Activation

An ADMIN, with step-up, chooses "Activate on Celo" on a Gnosis account
(`startActivationAction`). Celo must be on for the fund (Settings, token tab; offered only when the fund token is on Gnosis), and the Gnosis account ACTIVE, not
archived, with no configuration warning, and its address proven by the seal (above).

1. The server finds the founding setup (`resolveFounding`: the recorded one when it gives the
   address, else a search in the owner rows (`setup-search.ts`), else the deployment calldata),
   checks that it gives the same address on Celo with the pinned proxy code, and reads Celo first
   (the verdict below).
2. It refuses while a signer change is open on Gnosis (`owner_change_open`), when too few founders
   can approve, or at 10 Celo accounts (`celo_limit`). Otherwise it writes the `ACTIVATING` row
   and the nonce-0 `MATCH_OWNERS` update in one database transaction under an advisory lock.
3. Founders approve: a passkey (`approveActivationAction`, checked on Celo against the signer
   contract) or a server key (`approveActivationWithServerKeyAction`, step-up). With one click this
   is skipped.
4. With enough valid approvals the relayer sends **one batch** through MultiSendCallOnly:
   `createProxyWithNonce`, the passkey signers' `createSigner`, and `execTransaction` of the update.
   Before sending it rebuilds the update from Gnosis (a different hash is `activation_stale`),
   simulates it (the end state must be today's signers), checks the relayer's balance, claims
   `ACTIVATING` to `DEPLOYING` and signs and stores the hash before the raw send. It waits up to 90 s
   for the receipt.
5. It then proves the result (below), reads owners and threshold from Celo, requires code at each
   passkey owner, and in one transaction marks the row `ACTIVE` with its seal, the update
   `EXECUTED` and writes the owner rows. Owners are told (`safe_created`).

"Try again" (`retryActivationAction`) runs the same path; "Cancel" (`cancelActivationAction`)
deletes an `ACTIVATING` row only.

## When a Celo Safe is trusted

Whoever knows the founding setup could create that address on Celo first, so the server never
decides from owners or nonce alone. A Celo account is `ACTIVE`, or gets an owner update, only if
one of these holds (`activation.ts`, `storage-root.ts`, `activation-relayer.ts`):

- **Our own broadcast**, mined with success, whose calldata read back by hash is ours: from the
  relayer to MultiSendCallOnly, creating the proxy with the founding setup and containing our
  update when signers changed.
- **The storage-root proof**: `eth_getProof` at the head: the code hash is the pinned proxy code
  and the storage hash equals the root of a fresh Safe with the founding setup
  (`freshSafeStorageRoot`). This shows the storage **now**: no module, guard, approved hash
  (`approvedHashes` lives in the Safe's storage), other owners or threshold. It does **not** show
  that nothing ever ran: a zero slot is not in the trie, so an execution that wrote everything
  back, the nonce included, leaves the same root, and what it did elsewhere (an ERC-20 allowance)
  is not in the Safe's storage at all. So for a proxy we did not create ourselves the logs are
  read too (`freshOrHistory`), for one click as well: an execution that is not our update is
  **taken**. When the node cannot give the logs, the Safe stays fresh: with changed signers our
  update is still needed and `finish` judges the logs again once it is mined; with one click the
  founders are today's signers, who control the Safe anyway, so refusing would only lock them out.
- **The full log history**: it shows the setup, and the first execution is nonce 0 with exactly
  our update's fields. Without an execution the Safe is fresh.

**Absent**: no code at the address at the head block. The proof's code hash is keccak("") or,
for a missing account on geth-style nodes, all zero; the all-zero answer and a proof that says
"used" are confirmed with `eth_getCode` at the same block (no code: absent; a failed read: cannot
verify). Absent only leads to our batch creating the proxy, which reverts whole if code appeared
meanwhile.

**Taken**: someone else executed first. The row stays `ACTIVATING` with `celo_address_taken`, start,
approval and deployment refuse, and the panel says not to send money there. "Cancel" deletes the
row but the next start finds it taken again. **Cannot verify**: the history is incomplete, or storage
changed without a logged execution, or logs and state disagree (`celo_unverified`: the panel says
the address could not be checked and nothing is sent there until it can be; a failed read is `relayer_failed`). Nothing changes
and it is tried again later. A node without `eth_getProof` falls back to the log rules alone.
"Ours" and "taken" are cached for 5 minutes, "fresh" never.

## Limits

- 5 sends per activation (`MAX_ACTIVATION_BROADCASTS`, kept across Cancel and start again; a send
  that never left the process is refunded).
- 10 Celo accounts per fund (`MAX_CELO_SAFES_PER_FUND`, all statuses). 10 display tokens on Celo
  per fund (`CELO_TOKENS_MAX`).
- Gas cap 3,000,000 per activation send. The relayer must hold gas x price x 1.5 or the send
  fails with `relayer_no_gas`; the same check guards each Celo execution (`requireRelayerGas`).
  The low-gas banner on a Celo account shows under 1 CELO.

## Server-key hold

A server-held founding key (legacy `FundSigner`) is **kept** (`key-hold.ts`, `serverKeysHeldForCelo`)
while Celo is on, it founded an ACTIVE Gnosis account of the fund (archived ones too: they can be
unarchived and activated later), and that account is not ACTIVE
on Celo. The hold narrows to the recorded founders only when the Gnosis address is `proven` by the
seal and the setup gives it back; otherwise (no seal, no key to check it, `differs`, no setup)
every key that was ever an owner is held: a wrong narrowing would erase a key for good. `retireServerKeys` does
not erase a held key. It is released at the next sync after activation or after Celo is switched
off. So switch Celo on **before** the keys of a Safe founded with server keys are replaced.

## Paired changes

Once an account is active on both chains, a signer change goes on both as a pair
(`proposeOwnerChange`, `proposePair` in `proposals.ts`, `paired.ts`): both halves are written in one
transaction with one `pairId`, each is signed and executed on its own chain, and reject or withdraw
act on both. When the pair cannot be made now the change is refused with `pair_impossible` and a
reason: the two chains' signers differ (`chains_differ`), Celo cannot be read (`celo_unreadable`),
or the new signer's contract cannot be created on Celo, e.g. the relayer has no CELO
(`celo_signer`; a key failing validation or a refused external wallet stays a plain refusal).

- **Withdraw** takes a pair whole or not at all, so it never sets the chains apart by itself.
  Every side still open (`PENDING` / `FAILED`) must allow it under `withdraw-rule.ts` (the proposer
  always; an owner of the Safe or a fund OWNER only while nobody but the proposer signed), else
  nothing changes and the refusal is that side's code (`withdraw_signed`, `not_owner`). Sides that
  ran or were replaced do not count and are never touched; a side being sent (`EXECUTING`) refuses
  the whole. `withdrawPair` reads who owns each Safe first, then in one database transaction locks
  every row of the pair in id order, checks each side after the locks and deletes them all, each
  delete carrying its condition again: a signature arriving meanwhile rolls the whole back. Step-up
  is asked once, before anything goes, when any open side needs it. The card offers Withdraw only
  when every open side allows it (`wholePairWithdrawRight`); otherwise Reject is the way.

- **Match**: if the signers differ (for example one half of a pair executed), the page shows the
  difference with "Match Celo to Gnosis" (`matchOwnersAction`, step-up), or "waiting" while a pair
  is open. It proposes a `MATCH_OWNERS` update bringing Celo to Gnosis.
- **Stale match**: a match built for an older state is refused at signing (`match_stale`) or, at
  execution, released back to `PENDING`.
- **Gnosis only**: after `pair_impossible` the dialog (owners card, migration banner) offers
  "Change on Gnosis only" beside what helps (match first, try later), and says Celo keeps its
  signers, so removed people can still approve there until it is matched. It sends the same input
  with `gnosisOnly: true`; the server checks again and accepts it only while a reason above holds
  (else `pair_possible`, back to the pair), only from the Gnosis row, with the same role, step-up,
  owner rules and reviewed-address check. It writes one Gnosis row whose summary carries
  `scope: "gnosis_only"`, shown as "Gnosis only" on the card and in the signing dialog.
  `verify/check.ts` allows the mark only on the four owner change kinds on Gnosis; all it does is
  exempt that row from the lone-change rule (`pair-scope.ts`), so a database writer gains nothing
  the Gnosis signers do not see labelled and sign. While it is open, `getDrift` reports
  `gnosisOnlyOpen` (not `explainedByOpenPair`) and "Match Celo to Gnosis" is refused with
  `owner_change_open`: a match built before it would go stale when it runs. Match once it is done.
- **Lone change**: an owner change proposed on the Gnosis account while Celo was still activating
  is a single transaction. Once the account is active on both chains it is neither signed nor
  executed (`change_one_chain`, row error `change_one_chain:`, tryExecute reason `pair_required`):
  withdraw or reject it and propose it again; it then goes on both networks. The card knows it
  from the rows alone (`pair-scope.ts isLoneOwnerChange`, the server's rule) and offers only
  Withdraw / Reject. While Celo is still activating, the Gnosis account changes alone and the
  pending activation goes stale (it is started again).

## The signing host

With `SIGNING_HOST` set ([safe-passkeys.md](./safe-passkeys.md#signing-host-signing_host)),
passkeys sign on that host only. For Celo:

- **Pairs.** The pair dialog (`pair-sign.tsx`) lists both networks; each Approve is a link to
  `/t/<that side's id>` with the "You sign on …" note. Proposing a pair shows the dialog instead
  of redirecting to one side. A single Celo transaction follows the normal redirect. On the
  signing page, the done state of one side links to the other when that side is still
  `PENDING` and the same person can sign it now: `submitSignature` asks `getPairs` for the
  sides and runs the full `load()` gate (membership, Safe `ACTIVE`, the user's own passkey
  owner, key place, already signed, the check) on each; a side that fails is never named.
  The link is built from the configured signing URL, and the page shows it only for a
  same-origin `/t/<id>`.
- **Activation.** The panel links to `/t/<activation tx id>`. There, the signing core
  recognises the nonce-0 `MATCH_OWNERS` of an `ACTIVATING` Celo row (`activationOfTransaction`)
  and calls the activation functions with the signing origin: ADMIN or OWNER of the fund (else
  `not_found`), the founder passkey chosen by the panel's own rule (`approvingFounderOf`: a
  ready key first, else a replaced one), then every activation check as from the panel. Enough
  approvals deploy it there, as from the panel. `signingKeyPlace` holds inside the activation
  core: a fund origin while the host is on is `signing_moved`, a key whose rpID does not fit is
  `signing_key_elsewhere` (also with the host off, for a key made for the signing host). The
  fund actions `prepareActivationSigningAction` / `approveActivationAction` answer
  `signing_moved` first. A server-held founding key still approves on the fund page (step-up),
  and a one-click activation stays there. A replaced founding key gets "I no longer have this
  passkey" next to the link, since its failed ceremony now happens on the other host. The way
  back is `<Gnosis Safe>?chain=celo` while activating, the Celo row's own page once `ACTIVE`.
- **Moving a key** to the signing host during an activation: the founder's old key stays a
  founder (the founding set is fixed) and still approves on the signing host (an apex rpID
  covers it). If the move's owner swap executes on Gnosis first, the activation goes stale
  and is started again with the new owners.
- **Sync** never runs for an `ACTIVATING` row (nothing is imported for an activation); an
  `ACTIVE` Celo row imports a passkey confirmation only when it was made on the origin the fund
  signs on now, as on Gnosis.
- **Display.** Network Celo (42220), CELO, celoscan. No Celo ERC-20 is pinned
  (`verify/chains.ts` has Celo's native decimals only), so tokens there show as unknown with
  their address. A Gnosis-only change shows the fixed Gnosis-only warning, a Celo match
  "Update Celo signers to match Gnosis". The Signers tab's "older key" mark and the quorum
  warnings (with the network) cover Celo rows.

## What stays on Gnosis only

The fund token, cards, mints, payouts and conversions. It is enforced by comparing the Safe's chain
with `Fund.tokenChainId`, not by a flag: `proposeTokenTransfer`/`resolveTransferToken` refuse the fund
token off its chain, `convert/engine.ts` and `fund/payment-settings.ts` use the token chain only.
On Celo an account holds CELO and added display tokens (Settings, token tab,
`celo-settings-actions.ts`; needs Celo on to add, removing is always allowed).

## Switching Celo off

`setCeloEnabledAction` sets `celoEnabledAt` to null and deletes `ACTIVATING` Celo rows. `ACTIVE`
and `DEPLOYING` rows and their open paired changes stay; starting or sending refuses with
`celo_off`, but finishing what the chain already proves does not need the switch.

## Known limits

- **Until activation the founding signers control the address on Celo**, removed ones included:
  anything sent there before is theirs to move. Send nothing to the address on Celo until the
  account is ACTIVE there.
- An older owner update replayed on Celo by a stranger makes the address count as taken (only
  the current update counts as ours).
- External founders cannot approve (the app has no wallet connection).
- A "Gnosis only" change leaves Celo on its old signers until someone matches it: removed people
  can approve on Celo meanwhile. Nothing matches it automatically; the difference warning stays.
- Tested end to end on local forks of both chains only (`scripts/celo-e2e/`). Open until the first
  real activation: what Alchemy answers on Celo (`eth_getProof`, log ranges, old state) and Celo's
  real fee market.
