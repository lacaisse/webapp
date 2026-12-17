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

## Nothing leaves the machine

- `preload.cjs` is loaded into the app and the scripts with `NODE_OPTIONS=--require`. It fails closed: only
  127.0.0.1, localhost and `*.localhost` pass. The Alchemy hosts of Gnosis and Celo are answered from the local fork of
  that chain. Every other host, including Alchemy for other chains, is refused and written to `/tmp/lc3-e2e/egress.log`.
  This covers both `fetch` and `node:http(s)`.
- The browser aborts non-local requests too.
- The Safe Transaction Service is refused, so mirroring fails and is logged.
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
