# Celo for Safe accounts: plan

Removed again before the merge. Findings with path:line for every symbol: `/Users/mini/agent-work/la-caisse/.task-notes/lc3.md` ("findings"). Read it first and do not explore again. `SS` = `services/safe`, `ACC` = `app/(fund)/accounts`.

## Result

Settings > Token gets a Celo switch. Each Gnosis Safe page then has a Gnosis | Celo switch; the Celo side offers "Activate on Celo". Enough founding signers approve with their passkey, then one relayer transaction creates the Safe at the same address with today's signers. If the signers never changed it is one click. Afterwards the Celo side shows balances, sends, signatures, history and signers, and a signer change is made on both chains.

## Decisions

**a. Signing before deployment.**
- The signer update is one SafeTx, nonce 0, chain 42220, built by `batchCall`. `assertAllowedOperation` passes unchanged once Celo is in the map.
- The relayer EOA calls `MultiSendCallOnly.multiSend` directly: `createProxyWithNonce`, `createSigner` for each signing founder and each of today's passkey owners, `execTransaction`. Any failure reverts everything. Simulated on Celo with one and with several owner changes.
- Signer proxies go in the same batch, so nothing is left behind if people stop halfway; `createSigner` is idempotent. An approval is checked before that with the factory's `isValidSignatureForSigner`, which needs no proxy.
- Own send path, since the batch is not a SafeTx: simulate, estimate x1.2, cap `ACTIVATION_GAS_CAP` = 3,000,000 (measured 674k for 3 owners, 1.28M for 8), balance check, send. `EXEC_GAS_CAP` stays.
- Someone else may deploy the proxy first; the CREATE2 address commits to our initializer, so creation itself runs no foreign code. But a founding quorum (people removed since, or whoever holds a lost or retired founding key) can then run its own transaction at nonce 0: a delegatecall can write a module the list does not show, any owners, even the nonce back to 0. No read of the Safe's state can tell. So a Celo Safe is trusted (ACTIVE, or sent an owner update) only with one of two proofs, recomputed at every finish:
  - P1: our own broadcast (hash stored on the row before sending) mined with success, and its calldata read back by that hash is our batch: from our relayer to MultiSendCallOnly, `createProxyWithNonce` of the founding setup and salt, and, when signers changed, `execTransaction` of exactly our update after it.
  - Fresh is proven by storage root first: one `eth_getProof(address, [])` at the head block; the code must be SafeProxy 1.4.1's runtime code and `storageHash` the root computed locally from the founding setup (`storage-root.ts`: slot 0 singleton, `modules[0x1]`, the owner list with the sentinel, owner count, threshold, fallback handler; checked against five real Celo Safes). Equal: fresh at any age, no log scan. Different: never fresh, the logs decide between ours and taken. The same check runs right before sending our update to an existing proxy. All reads of one decision use that block. A node without `eth_getProof`: the log rule below alone.
  - P2: the address's whole log history from its creation. SafeL2 1.4.1 logs `SafeMultiSigTransaction` (additionalInfo = nonce, sender, threshold) before it runs the call, and modules need such a transaction to be enabled, so the first one is authentic. No execution log: fresh. First one at nonce 0 with exactly our update's fields: ours. Anything else: taken.
  - Taken is permanent: the row stays ACTIVATING with `celo_address_taken`, nothing is sent, the panel says not to send money there. History that cannot be read completely (range limits are split within a bound) means "cannot verify": never ACTIVE, nothing sent, try again later.
  - One click: the Safe must be fresh, or created by our own batch (P1).
  - Known limitation (L5): only the current update counts as ours. An older update, replayed by someone after its signatures became public and the signers changed, makes the address taken for good. Not handled on purpose: it would widen what we trust for a very unlikely case.
  - Ours on chain but a passkey owner's contract missing (our update copied without it): the claim is released and the next attempt sends the contract, then finishes. A used address's verdict ("ours", "taken") is kept 5 minutes in memory; "fresh" never.
- Sign locally, store the hash on the row (and on the update when the batch runs it), then send. An unclear send error keeps the claim; the hash decides. The broadcast budget (5) lives on the Gnosis row, so Cancel and Start again do not reset it; an attempt that sent nothing (refused and unknown by hash, or a failure between claim and send) is given back in the release's transaction; the 10-account limit is counted under a per-fund advisory lock.

**b. Owners change on Gnosis meanwhile.** The update is rebuilt from Gnosis chain state at every approval and just before sending. Another hash means stale: nothing is sent and the panel offers "Start again", which deletes the old attempt. Cancel deletes it too. Starting is refused while a signer change is open on Gnosis. A later change shows as drift (f).

**c. External founders count as unable to sign**, and the panel says so. The app has no wallet connection, the Transaction Service needs a deployed Safe, and pasting raw signatures is not for fund staff.

**d. Server keys.** An existing founding server key can approve (step-up, as today). `retireServerKeys` holds back erasing only while Celo is on, the key is a founder of an active, unarchived Gnosis Safe, and that Safe is not active on Celo. It is erased at the next sync after activation or switching Celo off. Otherwise the key goes right after its swap on Gnosis and activation is lost for good. The cost: a server-held key lives longer, though it controls nothing on Gnosis. **Flag for the person.**

**Who can still sign** is decided twice. By what we know: `ready` (current passkey or existing server key, still admin), `check` (replaced passkey, may still answer), or unable (`lost`, `left_team`, `key_deleted`, `external`). If ready + check + approved < founding threshold: blocked, with the reason per person. Then by the approval itself: a replaced passkey that does not answer is marked by its owner with "I no longer have this passkey" (reversible), which can turn the panel to blocked. Nothing is sent before all needed signatures are valid.

**e. Data model: a second `FundSafe` row** linked by `primarySafeId`. Transactions, signatures, owners, nonces, sync and execution already go by safe id and `safe.chainId`. A per-chain table would re-key all of them on live money paths; here lists only need a filter.
- Founding set: search the owner rows (removed ones too) by `addedAt` prefix and threshold; else the Gnosis deploy calldata. Accepted only if CREATE2 gives the Gnosis address. Stored on the Gnosis row; new Safes store it at creation.

**f. Paired changes.** Both rows share a `pairId` and are inserted in one database transaction before either can execute. Then each chain runs on its own.
- One dialog, two buttons: "Approve on Gnosis", "Approve on Celo" (Safari can refuse a second passkey prompt without a new tap). Partial signing is shown per chain.
- One executes, the other does not: "Done on Gnosis, waiting on Celo"; retry works per row.
- Withdraw or reject acts on every side still open, with a warning if one already executed.
- A new paired change needs equal signer sets on both chains, else `chains_differ`.
- Drift (sets differ, no open pair explains it): a warning with "Match Celo to Gnosis", one `MATCH_OWNERS` proposal signed by Celo's current signers. Gnosis is always the reference.

**g. UI.** Switching Celo off stops new activations, cancels those collecting (after a confirmation) and releases held keys. Accounts active on Celo keep working, paired changes included: hiding them would hide money and let signers drift. Custom tokens get a chain. The CELO contract is refused as a custom token, being the same balance as native CELO.

**h. Gas.** Same relayer address, funded with CELO. Balance must cover gas x price x1.5 before sending, else `relayer_no_gas`: approvals are kept and "Try again" works after funding. Warning below 1 CELO (an activation cost 0.14 to 0.26 CELO at 202.5 gwei).

**i. Access and limits.** ADMIN, fund from the host, `fundId` in every query. Step-up on start, one-click activation, server-key approval and match; a passkey approval is its own step-up. Record as for existing Safe actions: the transaction and signature rows (there is no Safe audit table). At most 10 Celo rows per fund and 5 broadcasts per activation; simulation before every send. Activation never goes to the Transaction Service.

## Rules for every piece

1. Conventions: findings, Facts.
2. Touch only your files; report a change needed elsewhere.
3. Never broadcast. Public RPCs get addresses and calldata only. No signature, key or RPC URL in logs or errors (`redact.ts`).
4. Gnosis behaviour must not change when Celo is off. Existing tests stay green.
5. Check: `npm run guard && npm run lint && npm run typecheck && npm run test`. The i18n parity script already fails on base (es -174, nl -70): do not make it worse.
6. Commit to your own branch with `git -c commit.gpgsign=false`.

## Shared interfaces

**Schema**
```prisma
Fund: celoEnabledAt DateTime?
FundSafe: primarySafeId String? // set on the Celo row only
  primary FundSafe? @relation("SafeCompanions", fields: [primarySafeId], references: [id], onDelete: Cascade)
  companions FundSafe[] @relation("SafeCompanions")
  foundingOwners String[] @default([]) // ascending, checksummed; [] = not known yet
  foundingThreshold Int?
  activationBroadcasts Int @default(0)
  @@unique([fundId, chainId, address]) // replaces [fundId, address]
  @@unique([primarySafeId, chainId])
FundSafeStatus: + ACTIVATING
FundSafeTxKind: + MATCH_OWNERS
FundSafeTransaction: pairId String? @@index([pairId])
FundPasskeySigner: lostAt DateTime?
FundDisplayToken: chainId Int @default(100) @@unique([fundId, chainId, address]) // replaces [fundId, address]
```
Two migrations: the enum values alone, then the rest, which fills `FundDisplayToken.chainId` from `Fund.tokenChainId` and creates each new unique index before dropping the old one. Only added columns and looser uniqueness, so live data cannot violate it and the previous release keeps running. A code rollback after an activation was started needs the Celo rows removed first (the old client does not know `ACTIVATING`).

**Life of a Celo row.** Created at start with the Gnosis row's address, saltNonce and name, `status ACTIVATING`, no owner rows, and (if signers changed) one transaction `MATCH_OWNERS`, nonce 0, PENDING. `ACTIVATING -> DEPLOYING` is the compare-and-set claim; DEPLOYING older than 5 minutes may be claimed again. Success: `ACTIVE`, with owner rows copied from the Gnosis row. Failure: back to `ACTIVATING` with `errorMessage`. Never `FAILED`.

**Chain helpers** (`SS/config.ts`)
```ts
export const CELO_CHAIN_ID = 42220;
export const CELO_TOKEN_ADDRESS = "0x471EcE3750Da237f93B8E339c536989b8978a438";
export function chainLabel(chainId: number): string // "Gnosis" | "Celo"
export function nativeSymbol(chainId: number): string // "xDAI" | "CELO"
export function lowGasWei(chainId: number): bigint // 0.05 | 1
```
`txServiceBaseUrl`: `SAFE_TX_SERVICE_URL` applies to chain 100 only; Celo uses `SAFE_TX_SERVICE_URL_CELO` or the public `celo` service.

**Error codes** (`SS/types.ts`, each with `fund.safes.errors.<code>`): `celo_off`, `celo_limit`, `chains_differ`, `owner_change_open`, `founding_unknown`, `founders_unavailable`, `activation_stale`, `relayer_no_gas`.

**Summary**: `SafeTxSummary` gains `{ kind: "MATCH_OWNERS"; added: {address, label}[]; removed: {address, label}[]; threshold: number; previousThreshold: number }`.

**Pure rules** (`SS/activation-rule.ts`, importable from the client)
```ts
export type OwnerSet = { owners: Address[]; threshold: number };
export function sameOwnerSet(a: OwnerSet, b: OwnerSet): boolean; // order and case ignored
export function findFoundingSet(a: { rows: { address: string; addedAt: Date }[]; address: Address;
  predict: (s: OwnerSet) => Address }): OwnerSet | null;
export function ownerTransitionCalls(a: { safe: Address; from: OwnerSet; to: OwnerSet }): SafeCall[];
  // from.owners in getOwners() order; [] when the sets are equal
export type FounderState = "approved" | "ready" | "check" | "lost" | "left_team" | "key_deleted" | "external";
export function founderState(a: { approved: boolean; kind: "PASSKEY" | "MEMBER" | "EXTERNAL"; isAdmin: boolean;
  replaced: boolean; lost: boolean; keyPresent: boolean }): FounderState;
export type ActivationPhase = "ready" | "collecting" | "stale" | "blocked" | "deploying" | "failed" | "no_gas" | "active";
export type ActivationView = {
  phase: ActivationPhase; safeId: string; celoSafeId: string | null;
  oneClick: boolean; // signers never changed
  founders: { address: Address; label: string; state: FounderState; isMe: boolean }[];
  foundingThreshold: number; approvals: number;
  today: { address: Address; label: string; missingOnCelo: boolean }[]; threshold: number;
  blockReason: "founders" | "founding_unknown" | "owners_missing" | "config" | "owner_change_open" | "limit" | null;
  sign: { mode: "passkey"; safeTxHash: Hex; passkeyId: string; handle: SigningPasskeyHandle; replaced: boolean }
  | { mode: "server_key" } | null; // what the viewer can do now
  error: string | null;
};
export function activationPhase(a: { status: "ACTIVATING" | "DEPLOYING" | "ACTIVE" | null; states: FounderState[];
  threshold: number; oneClick: boolean; stale: boolean; blocked: boolean; noGas: boolean; error: boolean }): ActivationPhase;
```
`missingOnCelo`: an external owner that is a contract on Gnosis with no code on Celo. It is a warning; it blocks (`owners_missing`) only if the remaining owners are fewer than the threshold, because the Celo Safe would be locked.

**Service and actions** (results `{ ok: true } | ActionError`)
```ts
// SS/activation.ts
getActivationView(a: { fundId; safeId; userId }): Promise<ActivationView>
resumeStuckActivations(): Promise<{ checked: number; activated: number }>
// SS/activation-actions.ts ("use server"); safeId is always the Gnosis row
startActivationAction({ safeId }) // oneClick: also deploys
approveActivationAction({ safeId, passkeyId, response }) // passkey founder
approveActivationWithServerKeyAction({ safeId })
retryActivationAction({ safeId })
cancelActivationAction({ safeId }) // also the first half of "Start again"
setPasskeyLostAction({ passkeyId, lost: boolean }) // own passkeys only
// SS/paired.ts
type PairSide = { safeId: string; transactionId: string; chainId: number; safeTxHash: Hex; executed: boolean; awaitingSignature: boolean };
ProposeResult and ProposeActionResult gain pair?: PairSide[] // Gnosis first
getPairs(fundId, pairIds: string[]): Promise<Map<string, PairSideView[]>>
type PairSideView = { safeId; transactionId; chainId; safeTxHash; status: FundSafeTxStatus; signatures: number; threshold: number; iSigned: boolean }
getDrift(fundId, primarySafeId): Promise<{ differs: boolean; explainedByOpenPair: boolean } | null>
matchOwnersAction({ safeId }) // in admin-actions.ts
// tokens
getDisplayTokens(fund, chainId = fund.tokenChainId); getExtraBalances(fund, addresses, chainId = fund.tokenChainId)
// services/fund/celo-settings-actions.ts
setCeloEnabledAction({ enabled }); addCeloTokenAction({ address }); removeCeloTokenAction({ tokenId })
```
`SigningPasskeyHandle` exists in `SS/action-types.ts`.

**Messages.** `fund.safes.celo.*`: `switch.{gnosis,celo}`; `panel.{title,intro,sameAddress,doNotSendYet,foundersTitle,foundersNeeded,todayTitle,todayThreshold,unchanged}`; `phase.{ready,collecting,stale,blocked,deploying,failed,noGas,active}.{title,body}`; `founder.{approved,ready,check,lost,leftTeam,keyDeleted,external}`; `block.{founders,foundingUnknown,ownersMissing,config,ownerChangeOpen,limit}`; `missingOnCelo`; `action.{activate,start,approve,tryOldPasskey,lostPasskey,foundPasskey,retry,cancel,cancelConfirm,startAgain}`; `pair.{badge,approveOn,approvedOn,doneOn,waitingOn,step,withdrawBoth,withdrawOneWarning,rejectBoth}`; `drift.{title,body,waiting,match,matchConfirm}`; `tx.matchOwners`. `fund.settings.celo.*`: `title,body,enable,disable,disableTitle,disableBody,activeCount,tokensTitle,tokensEmpty,addToken,nativeRefused,saved`. `pair.approveOn`, `approvedOn`, `doneOn`, `waitingOn` take `{chain}`; `foundersNeeded` takes `{count, total}`; `todayThreshold` takes `{threshold, total}`; `activeCount` takes `{count}`.

---

# Stage 1: foundation (3 pieces in parallel)

## Piece celo-base (sonnet)
Files: `prisma/schema.prisma`, two new `prisma/migrations/*`, `SS/config.ts`, `SS/types.ts`, `SS/relayer.ts`, `SS/passkey-signers.ts`, `SS/proposals.ts` (the lines named here only), `services/alchemy/client.ts`, `ACC/safes/format.ts`, `SS/transfers.ts` (one argument), and their tests.
- Schema and migrations as above. Compare the SQL with `prisma migrate diff`; apply it to a scratch database that has a display token on a fund with another `tokenChainId`.
- Celo entries: Safe contracts, MultiSendCallOnly, passkey contracts (same addresses as Gnosis), short name `celo`, explorer `https://celoscan.io`, Alchemy network `celo-mainnet`, `CHAIN_BY_ID` (`celo` from `viem/chains`). Chain helpers, `txServiceBaseUrl`, error codes, summary type.
- `relayer.ts`: export `walletClientFor` and the receipt-waiting helper for the activation sender; add `verifyPasskeySignatureForSigner({ chainId, hash, dynamicPart, x, y, verifiers }): Promise<boolean>` (a read of `isValidSignatureForSigner`; a revert is false, a network failure throws).
- `ensurePasskeySignerDeployed`: keep the on-chain check for any chain, write `deployedAt` / `deployTxHash` only for Gnosis.
- `proposals.ts`: `retrySafeDeployment` claims only rows with `primarySafeId: null` (it would deploy today's owners, at another address); `isOwnerChangeKind` includes `MATCH_OWNERS`; `createSafe` stores `foundingOwners` and `foundingThreshold`.
- `loadSafeTransfers` gets a last argument `chainId = fund.tokenChainId`, used for every read.
- `format.ts`: the new summary kind; low gas and native symbol by chain, with Gnosis output unchanged.

Check: rule 5; tests for config on both chains, both service variables and the retry guard; the migration run.

## Piece celo-rules (sonnet)
Files: `SS/activation-rule.ts`, `SS/activation-rule.test.ts` (both new). Throw only existing error codes (`invalid_state`), so it does not wait for celo-base.
- `findFoundingSet`: sort rows by `addedAt`, then address. For each prefix k = 1..n and threshold 1..k, predict with the prefix sorted ascending (compare lower-case). At most 20 rows; more returns null.
- `ownerTransitionCalls`: keep a local copy of the list in chain order. Swap removed for added owners pairwise (both sorted ascending, swap replaces in place), then either add the rest (new owner goes to the head, threshold unchanged) or remove the rest (threshold = min(current, count - 1)), then `changeThreshold` if it still differs. Deterministic: the same input gives the same calldata whatever the order of `to.owners`.
- `activationPhase`, first match wins: active, deploying, blocked, stale, no_gas, failed, collecting (a row exists), ready.

Check: replay the calls on a small linked-list model with Safe's revert rules, over a few hundred seeded random pairs of 1 to 8 owners; the target is always reached. Founding search with later additions and removals, and null on no match. One test per founder state and phase.

## Piece celo-messages (sonnet)
Files: `messages/{en,es,fr,nl}.json`.
All keys above plus the 8 error texts, really translated. Plain words: "signer", "approve", "account on Celo"; not "deploy", "proxy", "nonce", "threshold". `block.founders`: nothing was created, and what could help (an admin who left can be added again). `doNotSendYet`: send nothing to this address on Celo before it is active. `founder.external`: an outside wallet cannot approve here.

Check: same new keys and placeholders in all four; parity counts as before; added lines only.

**Bring together:** merge, `npx prisma generate`, rule 5. Review the migration and `ownerTransitionCalls` before stage 2.

---

# Stage 2: services (3 pieces in parallel)

## Piece celo-activation (opus)
Files, new: `SS/activation.ts`, `SS/activation-relayer.ts`, `SS/activation-actions.ts`, `SS/activation-schemas.ts`, `SS/key-hold.ts` and tests, `SS/activation.sim.test.ts`. Changed: `SS/migration.ts`, `app/api/cron/safe-sync/route.ts`.
- `resolveFounding(primary)`: stored set, rows, then the calldata of `deployTxHash` (only a direct call to our factory with our singleton). Always recompute CREATE2, also for a stored set.
- `start`: step-up; Celo on; primary is ACTIVE, unarchived, chain 100, no `configWarning`; no open owner change; under the limit; not blocked. Today's set comes from `readSafeState` on Gnosis. Create the row and its transaction together.
- `approve` (passkey): load the passkey with `findPasskeySignerById` and require the same fund, the same user and a founding address. A replaced passkey is allowed here and only here. Check for stale, run `verifyPasskeySignerAssertion` against the stored hash, then `verifyPasskeySignatureForSigner` on Celo, then store the signature. A repeated approval is a success. With enough approvals, deploy. Server key: the same with `signSafeTxWithSigner`.
- `deploy`, used by approve, retry, one click and the cron:
  1. Read Celo and decide by proof (decision a), never by owners or nonce alone. No code: send with `createProxyWithNonce`. Proven ours (P1/P2), or fresh one click: create any missing signer contracts, then finish. Fresh with an update to run: leave out `createProxyWithNonce`. Taken: blocked for good. Cannot verify: stop, try again later. Start does this first too, so an update already done finishes without new approvals.
  2. Reread Gnosis; stale means stop. Check the broadcast count.
  3. Build the batch with exactly `threshold` signatures; simulate; gas cap; balance check; claim and count the broadcast on the Gnosis row; sign locally; store the hash; send.
  4. Receipt failed, or missing: read the chain again before deciding. Never go back to ACTIVATING while the transaction may still be mined (stay DEPLOYING; the cron decides after 5 minutes). Mined with success: finish from DEPLOYING without releasing; a failed read leaves it DEPLOYING for the cron (Cancel stays refused). Reverted or unknown: release only when the chain shows nothing of ours.
  5. Finish: require proof P1 or P2 again, then read owners, threshold and configuration on Celo, and in one database transaction mark the update EXECUTED (with the hash that ran it, by relayer or external; a broadcast that only creates signer contracts is never recorded as the update's), copy the owner rows and set ACTIVE.
- `resumeStuckActivations`: stale DEPLOYING rows only, called by the cron after the sync; one failure must not stop the others.
- `key-hold.ts`: `serverKeysHeldForCelo(fundId): Promise<Set<string>>` by rule d; if the founding set is not known, hold any server key that was ever an owner of that Safe. One extra condition in `retireServerKeys`.

Check: unit tests for each branch: two approvals at once broadcast once, stale, front-run, lost receipt, no gas, another fund's or user's passkey, held and released key. `activation.sim.test.ts` runs only with `CELO_SIM=1`: the real builders with fresh P-256 keys against `forno.celo.org` by `eth_call` (as in `/tmp/lc3-sim/main.mjs`): one change, several, proxy already there, wrong signature.

## Piece celo-pairs (opus)
Files: `SS/proposals.ts`, new `SS/paired.ts`, `SS/admin-actions.ts`, `SS/action-types.ts`, `SS/action-helpers.ts`, `SS/schemas.ts`, `SS/sync.ts`, `SS/verify/check.ts`, `SS/test-fake-prisma.ts` and tests.
Builds on lc2's hardening (merged in lc3-celo-integrate): every side is checked by `services/safe/verify` like any proposal.
- Split `propose` into prepare (checks, hash, server-key signature), insert and finish (mirror, `tryExecute`). Single proposals behave as before.
- `proposeOwnerChange` refuses a Celo row today (`primarySafeId` → `unsupported_chain`). Replace that guard with the pair: resolve both rows from either id, require equal sets on chain, build each side from its own chain's owner order, insert both with one `pairId` in one database transaction, then finish each. Each side is an ordinary owner kind with its own summary and passes `checkSafeTx` with `txContextFor({fundId, chainId: side.chainId})`. The migration banner uses the same action.
- Adding a passkey owner: `checkPasskeySigner(row, chainId)` and `ensurePasskeySignerDeployed(row, chainId)` per chain (on Celo it does not write `deployedAt`). `requireAllowedExternalOwner` gets each side's chainId.
- `proposeRejection` and `withdrawProposal` act on all sides still open. If the second side fails, report it per side and do not undo the first.
- `matchOwnersAction`: Celo only, step-up, only when the sets differ and no pair is open; target = Gnosis chain state via `ownerTransitionCalls`; missing signer contracts first. The `MATCH_OWNERS` rule in `verify/check.ts` requires nonce 0 (the activation): allow any nonce for this action and keep the shape and summary checks.
- Celo sends: `proposeTokenTransfer` now refuses `safe.chainId !== fund.tokenChainId`. Allow a Celo row for `native` (CELO, 18 decimals in `verify/chains.ts`) and `custom:` tokens; never the fund token. `txContextFor` already gives per-chain custom tokens and the fund token only on its own chain. No token operation row. `getSafeTransfersAction` accepts a Celo row and passes its chain to `loadSafeTransfers`.
- Already done by lc2: generic sign, execute, retry, withdraw and reject refuse a Safe that is not ACTIVE. Only add a test with an ACTIVATING Celo row.
- Renaming, archiving and unarchiving a Gnosis row does the same to its Celo row. Archiving checks CELO and tokens on Celo itself, because `safeHoldsValue` skips other chains. It deletes an ACTIVATING row and is refused while DEPLOYING. A Celo row cannot be archived alone.
- Alerts: `proposed`, `signed` and `executed` per side as today. `sync.ts` already syncs ACTIVE Celo rows, so `owners_changed` comes per chain.

Check: tests for both inserted or none, threshold 1 with a server key (nothing executes before both rows exist), different owner orders, a new change refused after half a pair, withdraw and reject of both and of one, match at nonce > 0, cross-fund ids, Celo sends (CELO, a token, a Gnosis-only token refused), and tampered copies of each side refused by `checkSafeTx`.

## Piece celo-tokens (sonnet)
Files: `services/token/{display-tokens,extra-tokens}.ts`, `ACC/extra-balances.ts`, `SS/transfers.ts`, `SS/holdings.ts`, `ACC/safes/data.ts`, new `services/fund/celo-settings-actions.ts` and schema file, `services/fund/settings-actions.ts` (existing custom token add and remove only: put `chainId: fund.tokenChainId` in their queries), tests.
- `getDisplayTokens` for 42220: CELO always, plus the fund's tokens with `chainId` 42220; the xDAI and EURe switches do not apply. Add the chain argument everywhere listed under Interfaces; defaults keep Gnosis as it is.
- `loadSafeTransfers`: tokens of the given chain; the fund token only on its own chain. `safeHoldsValue`: read the Safe's own chain; null (unknown) still counts as it does today.
- `data.ts`: `getSafes` and the archived list leave out rows with `primarySafeId` and add `celo: { id, status } | null`; `getSafe` adds `primarySafeId` and `celo`; `getSafeBalance` stays for the fund token only; `getSafeTransfersFirstPage` takes the Safe's chain.
- Actions: ADMIN. Off deletes the fund's ACTIVATING rows on 42220, never ACTIVE or DEPLOYING ones. Adding a token: the same checks as today on chain 42220, at most 10 per chain, refuse `CELO_TOKEN_ADDRESS`.

Check: tests for both chains in each function; the same token address on both chains; off leaves ACTIVE rows; tenant scoping on remove.

**Bring together:** merge (no shared files), rule 5, then `CELO_SIM=1 npx vitest run services/safe/activation.sim.test.ts`. One strong security review of activation, pairs and the key hold before any UI is merged.

---

# Stage 3: screens (4 pieces in parallel)

Props are the shared types, so the pieces do not wait for each other. Until the merge, celo-page may have type errors only where it uses `CeloActivation` and the `pair` prop.

## Piece celo-settings-ui (sonnet)
Files: new `app/(fund)/settings/celo-section.tsx` and `celo-tokens-form.tsx`; a few lines in `app/(fund)/settings/page.tsx`, after the custom tokens section.
The switch, the number of accounts active on Celo, an in-app confirmation when switching off. Token list and add form only when on, modelled on `custom-tokens-form.tsx`. Filter the existing custom token list to the token chain.
Check: rule 5.

## Piece celo-panel (sonnet)
Files: new `ACC/safes/[id]/celo-activation.tsx`, `celo-activation-signers.tsx`.
`<CeloActivation view={ActivationView} hasPasskey={boolean} />`. Two short lists (founding signers with state, today's signers), a status line and one main button per phase: ready "Activate on Celo" ("Start" if not one click); collecting "Approve", or who is awaited; `check` "Try my old passkey", then after a failed try "I no longer have this passkey"; stale "Start again"; blocked the explanation only; deploying polls; failed and no_gas "Try again"; active a link. Step-up with `useStepUp`, signing with `assertSigningPasskey` and the handle from the view. A cancelled passkey prompt is not an error.
Check: rule 5; a screenshot of every phase from fixtures on a temporary page (removed again).

## Piece celo-page (sonnet)
Files: `ACC/safes/[id]/page.tsx`, new `ACC/safes/[id]/chain-switch.tsx` and `drift-warning.tsx`, `ACC/page.tsx`, `ACC/safes/data.ts`, `ACC/safes/[id]/transfer-dialog.tsx`.
- Switch shown when Celo is on or the Safe has a Celo row. Gnosis is `/accounts/safes/<id>`. Celo is `/accounts/safes/<celoId>` when active, else `/accounts/safes/<id>?chain=celo` with the panel. The page of an unfinished Celo row redirects there.
- On an active Celo row: show CELO and tokens, send, pending, history, owners, and relayer state in CELO.
  - `getSafes` and `getSafeBalance` read balances only on `fund.tokenChainId`, so add the Celo read (native plus `FundDisplayToken` with `chainId` 42220).
  - Leave out conversions, the migration banner and the fund token. Rename and archive point to the Gnosis side.
  - Opening either side syncs the other with `syncSafe`, best effort. The cron already syncs ACTIVE Celo rows.
- Signing on a Celo row uses lc2's dialog as it is (`signTxActions`). It already names Celo and CELO.
- Drift warning on both sides, with the match action on confirmation.
- Accounts list: `data.ts` already lists `primarySafeId: null` rows with `companions`. Show one row per account with a small "Celo" mark linking to it. Archived links use the row's own chain.
- The activation already sends one notice, `safe_created` on the Celo row. The page adds none.

Check: rule 5. Nothing changes for a fund without Celo.

## Piece celo-pair-ui (sonnet)
Files: `ACC/safes/[id]/pending-tx-card.tsx`, `owners-card.tsx`, `history-list.tsx`, new `pair-sign.tsx`, `ACC/safes/passkey-hooks.tsx`.
- `<PairSign sides={...} />`: one row per chain, each with its own button and result.
  - Each button opens lc2's `LazySignTxDialog` for that side's transaction (`signTxActions`, `shown` from that side's card).
  - One ceremony per click: Safari allows WebAuthn only inside the gesture. Never call `assertSigningPasskey` directly.
  - Closing after one approval is allowed; the card then shows what is missing.
- Used after proposing a change (`useProposeAndSign` gives the first side) and from "Sign".
- Reject and withdraw texts name both chains, with the warning when one side is done.
- Pending cards take `pair?: PairSideView[]`; celo-page passes it from `getPairs`.
- `MATCH_OWNERS` in cards and history: added, removed and threshold from the summary. The dialog's `TxFacts` already shows the owner calls. The activation panel already signs through the dialog (`prepareActivationSigningAction`).

Check: rule 5. Single proposals look and work as before.

**Bring together:** merge settings and panel first, then pair-ui, then page (it uses both). Rule 5, `npm run build`, then the walk-through below.

---

# Stage 4: closing (1 piece)

## Piece celo-finish (sonnet)
Files: `docs/safe-passkeys.md`, `docs/container.md`, `AGENTS.md` (a few lines), `README.md` if it lists env variables, and small fixes found in the walk-through. Delete `docs/plans/celo-safes.md`.

**Verify the whole**
1. Rule 5 and the build. Migrations on an empty scratch database and on one at the previous migration with sample Safes.
2. The Celo simulation.
3. Locally, with a scratch database, a virtual authenticator and a stubbed relayer: one-click activation; 2 founders plus a 3rd added later; a replaced passkey that answers, one marked lost until blocked; owner change and switch-off during collection; paired add, half done, withdrawn; drift and match; operator and other fund refused.
4. With Celo off, accounts pages are unchanged and settings only gain the switch.

No local fork: this Mac has no anvil, hardhat or ganache, and docker no foundry image. The `eth_call` simulation runs the same transaction on real Celo state; only the receipt path waits for the first real activation.

# Where this does not split well
`proposals.ts` is one 1,680-line file, so Celo sends, pairing and withdrawal stay in one piece. Activation is one state machine and stays whole too.

# Estimates (working minutes, all rounds)
| Stage | Pieces |
|---|---|
| 1 | celo-base 6-14, celo-rules 4-10, celo-messages 4-8 |
| 2 | celo-activation 14-32, celo-pairs 14-32, celo-tokens 6-14 |
| 3 | celo-settings-ui 4-8, celo-panel 5-12, celo-page 6-14, celo-pair-ui 6-14 |
| 4 | celo-finish 10-22 |

Whole task, parallel work counted once, with merges and reviews: 55 to 110 minutes.

# Risks
- If too few founding keys answer, the same address on Celo is out of reach for good.
- Until activation the founding signers, even removed ones, control this address on Celo, so nothing should be sent there. Collected approvals stay valid until then, even after a cancel deletes our copy.
- Alchemy transfer history on Celo is unconfirmed (needs our key). If missing, history shows its load error; La Caisse's own transactions still appear.
- Safes made with other contract versions fail the address check: blocked, `founding_unknown`.

# Release
1. Enable Celo Mainnet in Alchemy for the app behind `ALCHEMY_API_KEY`; test `eth_chainId` and `alchemy_getAssetTransfers`.
2. Send CELO to the relayer address shown on Accounts; 5 CELO is ample for a start.
3. No new variable is required (`SAFE_TX_SERVICE_URL_CELO` is optional).
4. Run the migrations, then deploy.
5. For a Safe founded with server keys: switch Celo on before finishing its move to passkeys.
6. First activate a Safe that holds little, check owners and threshold on celoscan.io, then send a small amount each way.

# Questions for the person
1. May a founding server key be kept until Celo is activated or switched off (decision d)? Assumed yes.
2. Were your Safe's first two signers passkeys or the older server-held keys, and were they replaced since? An erased key cannot come back, and activation may then be blocked.
3. If it is blocked, do you want a new Safe on Celo with another address later? Not in this plan.
