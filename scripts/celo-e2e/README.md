# Celo activation end to end, on local forks

Runs the real app (`next dev`) against anvil forks of Gnosis and Celo and a scratch Postgres, with passkeys from Chrome's
virtual authenticator. Real Safe contracts, real receipts. Not part of `npm test` or CI.

## Needs

- Foundry's `anvil` and `cast` (1.10 or later, for `--celo`) in `$E2E_FOUNDRY`
- Postgres binaries in `$E2E_PG_BIN` (default `/opt/homebrew/opt/postgresql@17/bin`)
- node on the PATH, `npm ci` and `npx prisma generate` done, Google Chrome installed
- Free ports 8645, 8646, 55460 and 3000 (`E2E_*_PORT` to change)

## One command

```sh
E2E_FOUNDRY=/path/to/foundry scripts/celo-e2e/up.sh     # forks, database, seed, app
source /tmp/lc3-e2e/env.sh && node scripts/celo-e2e/walk.mjs   # scenarios A and B, checks on both chains
node scripts/celo-e2e/pairs.mjs                          # paired signer changes on B (after walk.mjs)
node scripts/celo-e2e/gnosis-only.mjs                    # "Change on Gnosis only" (after pairs.mjs)
scripts/celo-e2e/down.sh                                 # stops everything, deletes /tmp/lc3-e2e
# down.sh stops only the processes in $E2E_DIR/pids and deletes $E2E_DIR only if it is under
# /tmp and holds the rig's marker file (.celo-e2e-rig, written by up.sh). The tsx scripts
# (create-safe, legacy-safe, activate, frontrun, drift-match) import lib/rig-guard.mjs first and
# stop unless E2E_DIR has the marker, DATABASE_URL is 127.0.0.1/localhost on E2E_PG_PORT and the
# preload is active.
```

`walk.mjs` covers these scenarios, each through the browser:

- A: two passkey founders on a 2-of-2 Safe (made before the address seal, so it has none), then a third signer added
  on Gnosis, Celo switched on. The Celo panel asks to confirm the Gnosis address first (no Start; screenshot
  `/tmp/lc3-seal-confirm-first.png`); the owner confirms it with the dialog on the Gnosis page, then the activation is
  started and approved by both founders.
- B: an app-made Safe whose signers never changed, activated in one click.

After each scenario it reads both chains back and compares them: code, owners and their order, threshold, nonce,
singleton, fallback handler, guard and modules. Screenshots go to `/tmp/lc3-e2e-*.png`.

`pairs.mjs` runs the pair screens on B, which `walk.mjs` leaves active on both networks (Owner, Admin2, Admin3; 2 to
sign). Each step is read back on both forks and in the database (`rows.mts`):

- 2: Admin4 added from the Gnosis signers tab. The Gnosis signing dialog opens first, then "Approve on Celo"; Admin2
  approves both. Each person gives exactly one passkey signature per network (counted in the browser).
- 4: Admin4 removed while the relayer has no CELO: Gnosis runs, the Celo side shows `relayer_no_gas` and a Retry
  (390 px); the relayer is funded again, Retry, both networks equal.
- 6: a pair rejected (a rejection on each network, both approved, both nonces used, the change SUPERSEDED); withdrawn
  by its proposer (no step-up); by another owner while only the proposer signed. After Admin2 signed the Gnosis side
  a third owner gets no Withdraw (a pair goes whole or not at all; Reject stays), and the proposer withdraws it.
- 7: Gnosis runs and the Celo side is withdrawn: the drift warning appears, "Match Celo to Gnosis" on the Celo page at
  390 px, two approvals, the warning is gone.

`gnosis-only.mjs` makes its own account "Celo E2E G" (Owner, Admin2, Admin3; 2 to sign) through the services, activates
it, and tries the choice the page offers when a signer change cannot go on both networks:

- a: the chains differ (a pair adding Admin4 runs on Gnosis, its Celo half is rejected). Removing Admin3 is refused as
  a pair (`pair-blocked-chains_differ`); "Change on Gnosis only" opens the signing dialog marked "Gnosis only"; two
  approvals; Gnosis changes and Celo does not (one row, `scope: gnosis_only`, no pairId); the Celo page asks to match;
  the match makes them equal.
- b: Admin6 registers a new signing passkey (no contract on Celo) and the relayer has no CELO: adding Admin6 gives
  `pair-blocked-celo_signer`; Gnosis only works; the match first says the relayer lacks CELO, then works once funded.

Screenshots `/tmp/<prefix>-G*.png`. A Celo RPC that is down (`celo_unreadable`) is tried with the `celoDown` fault below.

`signing-host.mjs` runs with the signing host on, on a fresh rig of its own:

```sh
scripts/celo-e2e/down.sh                                  # if a rig is up
E2E_SIGNING_HOST=sign.localhost E2E_FOUNDRY=/path/to/foundry scripts/celo-e2e/up.sh
source $E2E_DIR/env.sh && node scripts/celo-e2e/signing-host.mjs
```

`up.sh` then adds `SIGNING_HOST`, `E2E_SIGN_URL` and `PORT` to `env.sh`. Each person registers a key on
`http://sign.localhost:3000/key/<fundId>` (rpID `sign.localhost`; the keys of the other scripts are for the fund host and
cannot sign there), then on account "Celo E2E H": a third signer added on Gnosis (the proposer is sent to `/t/<id>`),
Celo switched on, the address confirmed, the activation approved by both founders on `/t/<activation tx>`, a paired
change (add Admin4) signed through the pair dialog's links and the done state's "Sign on Celo too", and one CELO send,
each read back on the forks. Screenshots `/tmp/<prefix>-H*.png` (the panel's link, the activation's signing page, the
pair dialog, the done state with the link to the Celo side, the send).

`--safe=<name>` runs pairs.mjs on another account active on both. `E2E_SHOT_PREFIX` changes the screenshot prefix
(`/tmp/<prefix>-P<step>-*.png`). The relayer's CELO is set with `anvil_setBalance` on the local Celo fork only.

## Nothing leaves the machine

- `preload.cjs` is loaded into the app and the scripts with `NODE_OPTIONS=--require`. It fails closed: only
  127.0.0.1, localhost and `*.localhost` pass. The Alchemy hosts of Gnosis and Celo are answered from the local fork of
  that chain. Every other host, including Alchemy for other chains, is refused and written to `/tmp/lc3-e2e/egress.log`.
  This covers both `fetch` and `node:http(s)`.
- The browser aborts non-local requests too.
- Safe's services (`SAFE_QUEUE_SERVICE_URL`, the Transaction Service) are refused, so mirroring fails and is logged.
- Each `eth_sendRawTransaction` goes to anvil and is logged in `rpc.log`.
- Keys are made for each run: the relayer key in `env.sh` (mode 600), passkeys in `people/`. They live in
  `/tmp/lc3-e2e` and nowhere else.

## What the preload emulates

- `alchemy_getAssetTransfers` answers an empty list.
- `alchemy_getTokenBalances` is answered from `balanceOf` calls.
- `eth_getProof` is refused for an account that existed before the fork. Anvil answers the upstream storage hash there
  even after local writes. For accounts created on the fork, anvil's root is correct (checked against `storage-root.ts`).
- An archive node is emulated for the creation-block search. The public Celo RPC has no state for old blocks, so for
  an account with no code at the fork, `eth_getCode` before the fork is `0x` and `eth_getLogs` starts after the fork.
- Faults are set in `/tmp/lc3-e2e/faults.json`, and each is used once:
  - `{"dropSendAnswer":1}`: the send is accepted but its answer is lost.
  - `{"refuseSend":1}`
  - `{"exitAfterSend":1}`: the process dies before the receipt.
  - `{"exitBeforeSend":1}`: the process dies after the hash is stored and before the send.
  - `{"celoDown":true}`: not used up: every Celo RPC request fails like a network error until the key is removed.
    The app reads the preload at start, so restart `next dev` after changing `preload.cjs`.

## More scenarios (service scripts)

Run these with `source /tmp/lc3-e2e/env.sh` and
`NODE_OPTIONS="$NODE_OPTIONS --require $PWD/scripts/celo-e2e/service-shim.cjs" npx tsx scripts/celo-e2e/<script>`.

- `create-safe.mts <name> <threshold> <emails,> [externalAddresses,]`: the app's `createSafe`. It first moves the
  fund's earlier Safe rows back one day, because the app allows 5 a day.
- `legacy-safe.mts <name> <threshold> <emails...>`: a Safe as made before today's owner rules (for example 2-of-2),
  with no recorded setup.
- `activate.mts start|retry|resume|cancel|view <gnosisSafeId> [email]`: the activation service, then the rows.
- `frontrun.mts bare <id>`: someone else creates the bare proxy first.
- `frontrun.mts rigged <id> <founderKeys,>`: founding EOAs run their own nonce-0 transaction on Celo.
- `drift-match.mts <gnosisSafeId> <email> [--propose]`: `getDrift`, then "match Celo to Gnosis".

The cron is `curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/safe-sync`. Age a DEPLOYING
row first with `update "FundSafe" set "updatedAt" = (now() at time zone 'utc') - interval '6 minutes'` (the column
is UTC).

## Quirks

- `next dev`'s HMR socket can put the auth host's login page in a reload loop, so `lib/ui.mjs` stubs it.
- `next dev` rewrites `AGENTS.md`; restore it afterwards.
- Anvil's Celo base fee decays on empty blocks, so measure gas in units and price it at the live gas price.
