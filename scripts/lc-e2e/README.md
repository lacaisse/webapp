# lc-e2e: local end-to-end run of the Safe feature

One command drives the real app (`next build` + `next start`) in Chrome against an **anvil fork of
Gnosis** and a **scratch Postgres**. Nothing is sent to a live chain or service and no real key is used.

```sh
node scripts/lc-e2e/run.mjs                    # mode "new": this checkout, fresh schema + seed
node scripts/lc-e2e/run.mjs --mode upgrade     # the old code fills the database, then migrate + this checkout
node scripts/lc-e2e/run.mjs --mode old-smoke   # the old code against this checkout's schema
node scripts/lc-e2e/run.mjs --mode sign        # release 2: SIGNING_HOST set, fresh database, every signature on sign.localhost
node scripts/lc-e2e/run.mjs --mode sign-upgrade  # release 1 data (no SIGNING_HOST), then the flag on, then off again; apex lacaisse.test
node scripts/lc-e2e/run.mjs --mode all         # the five, one after the other, one report
```

Before a run on a fresh checkout or after a merge: `npm ci` and `npx prisma generate` (the run builds the app
itself unless `--skip-build`). Nothing else: the harness makes its own database, chain, keys and environment.
A full `--mode all` takes about 30 minutes (the old code is built once and cached under `/tmp/lc-e2e/cache`).

Options: `--only a,b` runs only these flows (and whatever they need from earlier flows: pick them in order),
`--skip-build` reuses this checkout's `.next`, `--old-commit <rev>` (default `e41b53c`), `--headed`,
`--fork-url <url>` (default `https://rpc.gnosischain.com`, only read by anvil), `--fork-block <n>`,
`--keep` keeps the run folder, `--mail lettermint|resend` the email provider the app uses (default `lettermint`;
`--old-commit` code from before Lettermint always uses Resend).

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
| Safe Queue Service and Transaction Service | one in-memory mock serving both (`SAFE_QUEUE_SERVICE_URL`, `SAFE_TX_SERVICE_URL`) |
| CoW orderbook | `api.cow.fi` answered locally (`lib/cow.mjs`) for the app (through the egress trap, throwaway CA) and the browser (through the front proxy): quotes follow the fork's Chainlink EUR/USD feed, an order post answers the uid computed from the EIP-712 order |
| mail | an in-memory sink speaking the send calls of Lettermint (`LETTERMINT_BASE_URL`) and Resend (`RESEND_BASE_URL`), with dummy tokens |
| the app's other egress | `NODE_USE_ENV_PROXY=1` + `HTTP(S)_PROXY` to a trap that refuses and records every non-local host. The old code has no `LOCAL_CHAIN_RPC_URL`: its fixed Alchemy URL is answered by the trap from the fork, with a throwaway CA (`NODE_EXTRA_CA_CERTS`) |
| browser | Chrome with `--proxy-server` to a front proxy: `https://<apex>` and `https://<sub>.<apex>` on the default port are answered with a throwaway certificate (trusted by its SPKI hash, `--ignore-certificate-errors-spki-list`) and forwarded to `next start -H localhost` (the app hands a session only to https origins on the default port); other hosts are refused and recorded. One context and one virtual WebAuthn authenticator per person (and per signing-host tab). The apex is `localhost`, or `lacaisse.test` in `sign-upgrade` |

`next start` listens on `-H localhost`, not `-H 127.0.0.1`: Next 16 compares `proxy.ts` rewrites against the
request's own host name and with 127.0.0.1 takes every rewrite (member pages, signing host) for an external one
and answers 404.

The harness builds the app's environment itself (nothing from your shell, no `.env*` file: it refuses to run
if the checkout has one) and **refuses to start** unless the RPC, queue and transaction service, mail and proxy URLs are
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

## Signing host (release 2)

`sign`: the app with `SIGNING_HOST=sign.localhost`. Every flow above that signs or registers a key follows the
buttons the app shows to `https://sign.localhost/t/<id>` or `/key/<fundId>` (page objects `signHere`,
`registerOnKeyPage`, `readSignPage` in `lib/pages.mjs`); the hash and fact checks read the `/t/<id>` page.
Amounts are compared by number only (the symbol next to it is not relied on).

`sign-upgrade` runs under the made-up apex `lacaisse.test` (fund `alpha.lacaisse.test`, signing host
`sign.lacaisse.test`), so release 1 keys get rpId `lacaisse.test`, which is valid on the signing host, as in
production. Chrome refuses rpId `localhost` on `sign.localhost`, so this mode cannot run under `localhost`.
`Fund.domain` stays the canonical `alpha.lacaisse.eu` (`services/fund/host.ts`) and is reached at
`alpha.<APP_DOMAIN>`. Phases on one database and port: `sign-off` (no flag), `sign-on`, `sign-off-again`.

| flow (`sign-flows.mjs`) | checks |
|---|---|
| member-rewrites | under `next start`, the fund's `/login` is the member page once member login is on, the signing host's `/` its start page |
| sign-safe | a fresh 2-of-3 Safe whose keys have rpId = signing host |
| isolation-webauthn | on a fund page and on the auth host, `navigator.credentials.get` / `create` for rpId = signing host fail with SecurityError |
| signing-host-paths | 404 for other paths and methods on the signing host (after Next's own 308 for `//` and trailing slashes); `/signing*` 404 on every host; documented headers; a fund page cannot frame it |
| return-to | `return_to` to the signing host survives the login with its path; look-alike hosts are refused |
| people | not a member, OPERATOR, ADMIN without a key: the documented answer at `/t/<id>` and `/key/<fundId>`, no transaction details |
| tamper-sign-host | row changed after / before opening, seal changed, the server's answer altered in the browser (raw fields, hash, summary): blocked, passkey not asked, nothing stored or executed |
| return-trip | the back link shows the fresh state; back / forward through the back/forward cache (enabled in these modes) |
| create-form-key-tab | key registered in the new tab, the typed Safe name kept, the new key selectable |
| session-isolation | cookies of one host are not a session on the other; a fund-host step-up proof does not count on the signing host |
| step-up-sign-to-fund | a step-up proof made on the signing host (key prompt cancelled in the page) does not count on the fund host: a role change asks again |
| owner-marks | an add-owner of an outside address: unknown mark and `owner-compare-hint` on `/t`, no team-member label |
| token-marks | a WXDAI transfer shows its symbol and no mark; a display token not on the page's pinned list shows `unknown-token` with the "not known" message and its contract address, never the typed symbol or name |
| sign-out | the `sign-out` link on `/t` and `/key`: auth host login with no 4xx/5xx on the way, back on the same page as another admin (`signed-in-as` names it), the old account has no session left (fund host too); the posted form on the apex home: 303, then a GET page |
| carry-pending, stale-sign-moved, stale-register-moved, move-note, move-swap, moved-key-signs (sign-upgrade) | release 1 keys sign at `/t/<id>`; pages loaded before the switch get `signing_moved` and land on the signing host, nothing stored; one key moved, swapped on chain, signs |
| stale-register-moved (also) | `/key` for an older key: "move" checked by default with the calm note (`key-move-quorum`), "lost" shows the warning (`key-quorum`) and clears the box (B is below ADMIN for that moment so the notes show); the key is moved with "move" |
| move-swap (also) | `/t` labels the new key "Team member: <email>" and the removed one "(replaced key)", no unknown mark |
| older-key-off, older-key-on, older-key-after-swap | Signers tab `older-key` badge: none with the flag off, on A, B, C with it on, gone for C after the swap; none again in off-again |
| passkey-step-up (sign-upgrade) | K adds a login passkey on the apex account page, then answers the step-up on `/key` with it ("Confirm with a passkey") and registers a key; an assertion made on the auth host posted to the signing host's `verify-authentication` is refused (no proof, no session), the same with an assertion made on the signing host is accepted |
| off-again (sign-upgrade) | flag off again: the moved key gets `signing_key_elsewhere`, the others sign on the fund host |

`passkey-origin.mjs` (separate script, apex `lacaisse.test`) checks login passkeys on every host type.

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
| mirror | with an external owner, proposals and confirmations reach the (mock) queue service |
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
