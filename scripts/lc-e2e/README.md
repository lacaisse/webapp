# lc-e2e: local end-to-end run of the Safe feature

One command drives the real app (`next build` + `next start`) in Chrome against an **anvil fork of
Gnosis** and a **scratch Postgres**. Nothing is sent to a live chain or service and no real key is used.

```sh
node scripts/lc-e2e/run.mjs                    # mode "new": this checkout, fresh schema + seed
node scripts/lc-e2e/run.mjs --mode upgrade     # the old code fills the database, then migrate + this checkout
node scripts/lc-e2e/run.mjs --mode old-smoke   # the old code against this checkout's schema
node scripts/lc-e2e/run.mjs --mode all         # the three, one after the other, one report
```

Before a run on a fresh checkout or after a merge: `npm ci` and `npx prisma generate` (the run builds the app
itself unless `--skip-build`). Nothing else: the harness makes its own database, chain, keys and environment.
A full `--mode all` takes about 15 minutes (the old code is built once and cached under `/tmp/lc-e2e/cache`).

Options: `--only a,b` runs only these flows (and whatever they need from earlier flows: pick them in order),
`--skip-build` reuses this checkout's `.next`, `--old-commit <rev>` (default `e41b53c`), `--headed`,
`--fork-url <url>` (default `https://rpc.gnosischain.com`, only read by anvil), `--fork-block <n>`,
`--keep` keeps the run folder.

Exit code: 0 = every flow passed or is "not yet possible", 1 = a flow failed, 2 = the harness could not run.
The report (a table of flows, pass / fail / not yet possible with the reason) is printed and written to
`/tmp/lc-e2e/reports/`, with screenshots of every person's page for each failed flow and, on failure, the
app logs.

## Requirements

- Node from the repository's toolchain, `npm ci` done (playwright-core and viem come from `node_modules`).
- Google Chrome installed (playwright-core drives the installed one, `channel: "chrome"`).
- Postgres binaries (`initdb`, `pg_ctl`): found under `/opt/homebrew/opt/postgresql*`, or `LC_E2E_PG_BIN`.
- Foundry's `anvil` and `cast` (≥ 1.0): `LC_E2E_FOUNDRY`, `/tmp/lc2-foundry` or `~/.foundry/bin`.
- `openssl` and `git` on the PATH.

## What runs, and why nothing leaves the machine

| part | how |
|---|---|
| database | `initdb` of a new cluster in the run folder, on a free 127.0.0.1 port; migrations, `scripts/seed-staging.ts` (bundled with esbuild like the Dockerfile does) and a few rows on top (token WXDAI, display token BREAD, people C and D); stopped and deleted at the end |
| chain | `anvil --fork-url … --chain-id 100` on 127.0.0.1; reads go to the fork URL, every write stays on the fork |
| RPC | `LOCAL_CHAIN_RPC_URL` → a small proxy that answers `alchemy_getTokenBalances` / `alchemy_getAssetTransfers` / `alchemy_getTokenMetadata` from plain `eth_call`s and forwards the rest to anvil |
| relayer | a key generated for the run (`SAFE_RELAYER_PRIVATE_KEY`), funded with `anvil_setBalance` |
| Safe Transaction Service | an in-memory mock (`SAFE_TX_SERVICE_URL`) |
| CoW orderbook | `api.cow.fi` answered locally (`lib/cow.mjs`) for the app (through the egress trap, throwaway CA) and the browser (through the front proxy): quotes follow the fork's Chainlink EUR/USD feed, an order post answers the uid computed from the EIP-712 order |
| mail | an in-memory sink speaking the Resend API (`RESEND_BASE_URL`, read by the `resend` package) |
| the app's other egress | `NODE_USE_ENV_PROXY=1` + `HTTP(S)_PROXY` to a trap that refuses and records every non-local host. The old code has no `LOCAL_CHAIN_RPC_URL`: its fixed Alchemy URL is answered by the trap from the fork, with a throwaway CA (`NODE_EXTRA_CA_CERTS`) |
| browser | Chrome with `--proxy-server` to a front proxy: `https://localhost` and `https://<sub>.localhost` on the default port are answered with a throwaway certificate and forwarded to `next start` (the app hands a session only to https origins on the default port); other hosts are refused and recorded. One context and one virtual WebAuthn authenticator per person |

The harness builds the app's environment itself (nothing from your shell, no `.env*` file: it refuses to run
if the checkout has one) and **refuses to start** unless the RPC, transaction service, mail and proxy URLs are
on 127.0.0.1/localhost, the database URLs point at its scratch cluster, the relayer key is the one it just
generated (and has no history on the fork), and the Citizen Pay URLs are unset.

## Files

- `run.mjs` — options, environment and refusal, modes, report.
- `flows.mjs` — the flows. Chain facts are read with `cast` (owners, threshold, nonce, balances) and the
  database with `psql`, never through the app.
- `lib/pages.mjs` — **every visible text, role and id the flows use** (page objects). A UI change means an
  edit here only. Newer parts (address notices, confirm dialog, error texts, mail subjects) are selected by
  test id, role or structure, and their texts are looked up by message key in `messages/*.json` at run time
  (`msg`, `msgRe`), so a rewording in the messages needs no change here.
- `lib/cow.mjs` — the CoW orderbook stand-in and the settlement of an order on the fork (a solver added through
  the authenticator's manager, impersonated).
- `lib/browser.mjs`, `lib/chain.mjs`, `lib/mocks.mjs`, `lib/postgres.mjs`, `lib/app.mjs`, `lib/proc.mjs` — the parts.

## Flows

People: A (fund OWNER), B, C, D (ADMIN), E (VIEWER, no login, for the role change). All Safe owners sign
with passkeys, except the external wallets (throwaway viem keys).

Every signature goes through the signing dialog, and the dialog's facts are checked: the safeTxHash shown
equals the one computed here from the row's raw fields (viem `hashTypedData`), the row's hash equals it too,
and the full recipient and the amount are shown. Each flow also fails on any CSP violation or page error
(console, `pageerror`, `securitypolicyviolation`) in any person's browser.

| flow | checks |
|---|---|
| keys | A, B, C register signing keys; signer contracts have code on chain |
| create | form → review (the owner addresses listed) → create with step-up; `getOwners` / `getThreshold` on chain |
| fund | WXDAI, xDAI and EURe (storage slot found by search) reach the Safe on the fork |
| address-seal | the Safe created in the app is sealed at activation (`addressSeal`, `setupOwners`, `setupThreshold` = chain); no notice, copy button and deposit note shown |
| address-confirm | without a seal (new: removed in the database; upgraded: the Safe the old code created): amber notice, no copy; still proposes and signs; D (admin, not an owner) has no confirm button; at least one "please confirm" mail; B confirms with step-up, the dialog shows the chain's address, owners and threshold; then sealed, notice gone |
| address-differs | stored address changed (under a filled form) and seal changed (under an open signing dialog): red notice, no Propose / Sign / Withdraw / Reject, the server refuses with `address_mismatch`; a fully signed transaction is not executed by a sync; restored: the page is clean and it executes |
| withdraw-rule | another owner withdraws while only the proposer signed (step-up asked); once someone else signed, only the proposer may (no step-up); D, not an owner, never |
| transfer-token / transfer-native | proposed by A, signed by B / C, executed; recipient balance on chain |
| reject | B rejects A's pending transfer, A signs the rejection: the nonce is used on chain, nothing sent |
| tampered-row | a pending row's calldata is swapped and its hash recomputed: every dialog is blocked, nothing executes, Reject and Withdraw both still work and free the queue |
| step-up | create, role change, invite of an admin each ask; a Safe signature leaves no proof cookie |
| owner-add-external | external owner with holder + acknowledgement; holder stored; on chain |
| mirror | with an external owner, proposals and confirmations reach the (mock) transaction service |
| foreign-signer | D's signer row points at a foreign address: refused, never on chain |
| owner-add-member | D added and on chain |
| replace-key | C replaces the key; the old key (still an owner) must still sign a pending transfer until the swap |
| keys (also) | a first registration's dialog keeps the "create" title (message key, not the replace one) |
| owner-swap | swap of C's old key from the "Move to passkeys" banner; on chain |
| conversion | 94 % quote refused; quote, start, sign, pre-signature on chain (`preSignature(uid)`); a second conversion refused; the order settled on the fork by a solver; next step (mint) executed; DONE |
| real-setup | 2-of-3 with 1 passkey + 2 wallets: passkey + a wallet signature delivered through the tx service executes; the two wallets alone execute a transfer and swap the passkey out on chain; the app shows the owners after sync and sends owners_changed |
| alert-mails | SAFE_ALERT rows for every event type, sent to the sink |
| upgrade-sessions, upgrade-pending (upgrade) | old sessions still work and get a host; a proposal made by the old code executes after the upgrade |
| old-reads-alert-row (old-smoke) | the rollback procedure of the repository README: with a SAFE_ALERT row the old code fails on /emails (known limit), after the documented `DELETE` it works again |

Clean-up of a flow's leftovers (open proposals) is done in the database, as a test step only.
