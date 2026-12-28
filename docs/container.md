# Running La Caisse on an Org Machine runner

Production runs on Vercel with a Supabase database, and nothing in this document changes that. This is how the same code is prepared to run as a container on a dedicated Org Machine runner with plain PostgreSQL 17 on that machine. It is not live: the move happens in a later cut-over, staging first.

Two apps of this repository on one runner:

| App | `APP_DOMAIN` | Port | Health path | `/data` | Database role and database |
|---|---|---|---|---|---|
| `lacaisse-staging` | `staging.lacaisse.eu` | 3000 | `/api/health/ready` | no | `lacaisse_staging` |
| `lacaisse` | `lacaisse.eu` | 3000 | `/api/health/ready` | no | `lacaisse` |

Files: `Dockerfile`, `.dockerignore`, `docker/release.mjs` (release command), `docker/db-verify.mjs` (database comparison), `docker/collect-deps.mjs` (build helper), `scripts/seed-staging.ts` (synthetic seed), `scripts/check-db-lockdown.mjs` (row-level security check), `scripts/container-check.sh` (builds the image and tries it under the runner's settings, on this machine only), `scripts/db-move/` (moving the data).

## What the runner must still provide

Parts of this document describe features that the runner does not have yet. They are marked **Required, not yet available**, and nothing marked so can be used until Org Machine delivers it. The image itself builds and runs without them.

| Required from the runner | Today | Needed for |
|---|---|---|
| PostgreSQL 17 on the host, per app a database and its owner role; dumps, restore, import | no database | staging and production |
| A release command in a one-off container of the new image, before the new version starts | none | staging and production |
| A one-off command in the live image | none | staging and production |
| Scheduled calls (crons), with pause and resume | none | production |
| On-demand TLS certificates, with the app answering which names it serves | a fixed list of at most 10 names per app | production |
| Per app: stop grace (120 s) and memory limit (2 GB); no proxy timeout under 150 s | 10 s and 1 GB | production |
| Applying changed variables without a new commit | at the next release | production |
| Optional: the released commit as `GIT_COMMIT_SHA`; turning off the runner's `/_am/` paths on the signing host | neither | production |

## Build

```sh
docker build -t lacaisse-webapp .
```

- **Build arguments: none.** The app reads no `NEXT_PUBLIC_*` variable, so nothing is baked into the client bundle at build time. The runner passes none. (`NEXT_PUBLIC_APP_DOMAIN` is read by nothing.)
- **No secret and no database at build time.** `next build` only needs `DATABASE_URL` to be present: `services/db/prisma.ts` throws at import without it while Next collects route configuration. The Dockerfile sets a placeholder (`postgresql://build-placeholder@127.0.0.1:9/none`) for that one `RUN` only; nothing connects to it. No other variable is needed, and no environment value ends up in a prerendered page (checked by building with sentinel values and searching `.next/`).
- The build log shows 14 lines `BetterAuthError: You are using the default secret` while Next prerenders: Better Auth refuses to start without `BETTER_AUTH_SECRET`, Next drops those prerender attempts, and the route table is the same as a build with a secret. Nothing is wrong; the secret is a runtime variable.
- `NEXT_OUTPUT=standalone` is set by the Dockerfile only. Without it `next.config.ts` produces exactly the configuration Vercel builds (`next.config.test.ts`).
- Base image: `node:22-bookworm-slim`, pinned by the digest of its multi-arch index (linux/amd64 and linux/arm64). To refresh, run `docker buildx imagetools inspect node:22-bookworm-slim`, check both platforms are listed, and copy the top `Digest:` into the `NODE_IMAGE` default of the Dockerfile.
- Build egress: the npm registry, Debian's package mirror (`openssl`, `ca-certificates`) and `binaries.prisma.sh` (the `npm ci` postinstall of `@prisma/engines` downloads the migration engine for the build platform).
- The image runs as `node` (uid 1000). Application files belong to root and are read-only for the app; only `.next/cache` is writable. No `.env` file is copied into any stage (`.dockerignore` excludes them).

## Run

| | |
|---|---|
| Port | `3000` (`PORT`), on `0.0.0.0` (`HOSTNAME`, set in the image) |
| Command | `node server.js` (Next's standalone server) |
| Liveness | `GET /api/health`: 200 `{"ok":true}`, no database |
| Readiness | `GET /api/health/ready`: 200 when the database answers `SELECT 1` within 2 s, 503 otherwise. The probe runs on its own connection (same URL and TLS), with a 2 s client-side bound on connecting and on the query, and is closed afterwards; concurrent checks share one probe, and a probe past its deadline is dropped so the next check starts fresh. This is the app's health path on the runner, which waits up to 90 s for a 2xx before it switches traffic |
| Stop | `SIGTERM`: Next stops accepting connections, finishes in-flight requests and pending `after()` callbacks, then exits with 143 |
| User | `node` (uid 1000) |

The runner starts the container with a read-only root file system, a 256 MB `tmpfs` on `/tmp`, all capabilities dropped, `no-new-privileges`, a 1 GB memory limit, at most 512 processes, and the port published on `127.0.0.1` only. A release starts the new container, waits for it to be healthy, switches traffic and then stops the old one, so both run at the same time for a moment.

Both health paths answer on any `Host` (the proxy does not classify the host for them). `/api/health` exists everywhere. `/api/health/ready`, `/api/internal/hostname-allowed` and `/api/maintenance/reencrypt-app-cred` exist only in the image: without `DEPLOY_TARGET=container` (so on Vercel) they answer an empty 404.

**`after()` and shutdown.** Eight places schedule work after the response with Next's `after()`: the Citizen Pay pushes (`services/citizenpay/after-response.ts`: top-up URL, events webhook, treasury kind), `services/citizenpay/token-roles.ts`, the card holder syncs (`services/card/holder-sync.ts`, three), `services/card/publish-holder-name.ts`, `services/token-account/publish-name.ts` and the subscription emails (`services/fund-setup/admin-actions.ts`). Under the standalone server they run after the response is sent, and a `SIGTERM` waits for them: checked by accepting a subscription with a fake mail API that answers after 8 s and stopping the container right after the response; the email went out, the next log line was written, and the process exited (143) 8.2 s after the signal. An idle container stops in about 0.3 s. The runner's stop grace must leave room for the slowest of these: Citizen Pay calls time out after 15 s at most (3 s for the settings pushes), an email send has no timeout of its own, and a request can wait up to 120 s for a blockchain. A callback or request still running when the grace ends is cut by `SIGKILL`, as on Vercel when a function times out. **Required, not yet available:** a stop grace of 120 s and a memory limit of 2 GB for these apps (today 10 s and 1 GB).

### Database TLS

`DATABASE_CA_CERT` (the PEM of the CA that signed the database's certificate) turns on TLS with full verification for every connection: the app's Prisma client (`services/db/tls.ts`), the migration engine and the seed. The chain must lead to that CA and the certificate must name the host of the URL (a DNS name or an IP address SAN). The URL's own `sslmode` and related parameters are replaced. A PEM flattened to one line with literal `\n` is accepted. A malformed URL fails with an error that carries no part of it. Without `DATABASE_CA_CERT`, the app uses the URL as is, exactly as on Vercel.

The runner's own database is reached without leaving the machine and without TLS, so `DATABASE_CA_CERT` stays unset there.

Prisma's migration engine takes the CA as a file, so `release.mjs` writes it to a fresh private temporary directory (0700, file 0600), passes `sslmode=require&sslcert=<file>&sslaccept=strict` to the engine, and removes the directory when the migration ends. The engine on macOS cannot speak TLS 1.3; inside the image (Linux, OpenSSL 3) it can.

Without `sslaccept=strict`, Prisma's migration engine does not verify the server certificate at all, whatever `sslmode` says (`sslmode=verify-full` against a certificate from an unknown CA connects). So the release command never runs migrations over unverified TLS: with `DATABASE_CA_CERT` it verifies against that CA; without it, a URL whose `sslmode` is `require`, `verify-ca` or `verify-full` gets `sslaccept=strict` and is verified against the system roots (fails closed for a private CA). A URL without `sslmode`, or with `sslmode=disable`, is left alone (plain local Postgres).

### Behind the runner's edge

The app expects the edge to pass the original host: `Host` (and `X-Forwarded-Host`) = the name the browser asked for, and `X-Forwarded-Proto: https`. The connection from the edge is plain HTTP.

**Client address.** The in-memory per-IP attempt limiters (sign-up, member login, invite codes) key on `services/http/client-ip.ts`: the FIRST entry of `X-Forwarded-For`, else `X-Real-IP`, else one shared "unknown" bucket. The database limits on sign-in and account mails key on `services/auth/request-ip.ts`: the LAST entry of `X-Forwarded-For` (none = no per-address limit). The app trusts that header completely. So the edge must guarantee: every request reaching the app carries an `X-Forwarded-For` that the edge itself set to the address of the TCP peer it accepted, REPLACING (not appending to) any `X-Forwarded-For` the client sent. If the edge appended instead, a client could choose the first entry and dodge every limiter. Caddy does this by default as long as no `trusted_proxies` is configured; that also means no proxying CDN in front of the runner (every client would get the CDN's address). The container must not be reachable except through the edge (the runner publishes its port on `127.0.0.1` only).

Host handling does not depend on the scheme the request arrived with. `proxy.ts` classifies the host against `APP_DOMAIN`; absolute URLs (auth host, fund URLs, redirects, emails, Better Auth's base URL and trusted origins, the passkey RP ID) are built from `APP_DOMAIN` and `https` whenever `NODE_ENV=production` (always in the image). Session cookies stay host-only. A two-level `APP_DOMAIN` works: `acme.staging.lacaisse.eu` is the fund stored as `acme.lacaisse.eu`, and `a.b.staging.lacaisse.eu` is no fund.

### Domains and certificates

Production serves `lacaisse.eu`, `auth.lacaisse.eu`, the signing host, one subdomain per fund (created in the app at run time) and any custom domain a fund brings. The runner gives an app a fixed list of at most 10 names, without wildcards, each with its own certificate. Staging uses that list: the apex, the auth host, the signing host if set, and the fund hosts to be tried.

**Required, not yet available (production):** on-demand TLS, where the edge issues a certificate at the first request for a name the app allows. The edge asks the app with

```
GET http://127.0.0.1:<live port>/api/internal/hostname-allowed?token=<HOSTNAME_ASK_TOKEN>&domain=<name>
```

(Caddy's on-demand TLS `ask`: the configured URL ends at the token and Caddy adds `domain=`). A new fund then works without a release. Each name must resolve to the runner before it can get a certificate, so custom domains need their owners to change their DNS. Let's Encrypt issues at most 50 new certificates per registered domain per week; check the number of fund hosts before a cut-over.

### Platform endpoints

Both exist only in the image (empty 404 without `DEPLOY_TARGET=container`). Both are guarded like the cron routes: `Authorization: Bearer <CRON_SECRET>` (compared in constant time), 401 on a wrong or missing bearer, 503 when `CRON_SECRET` is unset. The hostname question also has a token form, below.

**`GET /api/internal/hostname-allowed?hostname=<lowercase fqdn>`** (on-demand TLS). For an edge that cannot send a header: when `HOSTNAME_ASK_TOKEN` is set (at least 32 characters, URL-safe, e.g. `openssl rand -hex 32`; shorter counts as unset), `GET /api/internal/hostname-allowed?token=<value>&domain=<name>` without an `Authorization` header is accepted too. A request with an `Authorization` header is judged by the bearer alone. `domain` is another name for `hostname`, read only while the token is set. Unset = bearer only. The token is a secret: keep the URL that holds it out of logs. Caddy includes the configured ask URL in the error it writes when a name is refused, so expect the token in the web server's error log; it is therefore a value of its own, separate from `CRON_SECRET`, that answers only whether a name is served. Answers: 200 for `APP_DOMAIN`, `auth.<APP_DOMAIN>`, `<sub>.<APP_DOMAIN>` of an existing fund, a registered custom `Fund.domain`, and `SIGNING_HOST` while it is set. 404 for anything else, including reserved subdomains (`www`, `api`, `admin`, `app`, `sign` when no signing host is set), deeper names, and `*.lacaisse.eu` names on a non-production apex. 400 on missing, repeated or malformed input (upper case, a port, a trailing dot) and when `hostname` and `domain` differ. Empty bodies. One unique-index lookup on `Fund.domain`, never a listing.

**`POST /api/maintenance/reencrypt-app-cred`** (APP_CRED_KEY rotation, built on `scripts/lib/app-cred-rotation*.ts`, the same code as `scripts/rotate-app-cred-key.ts`). With `APP_CRED_KEY=<new>` and `APP_CRED_KEY_PREVIOUS=<old>` in the environment, each call re-encrypts at most 50 cells sealed under the previous key, in one transaction, and answers 200 `{"done": <bool>, "reencrypted": <int>, "remaining": <int>, "skippedSeals": <int>}`. Call it until `done` is true; a call after that is a no-op (`{"done":true,"reencrypted":0,"remaining":0,"skippedSeals":0}`). Other answers mean "not done, read the app's log": 409 when a cell opens with neither key (nothing is written) or changed during the write (rolled back, call again), 500 when a key is malformed. The Safe address seals (`FundSafe.addressSeal`) count as cells: each is re-sealed under the new key. A seal that matches neither key does not stop the run: it is left as it is, counted in `skippedSeals` and logged with its row id (the CLI lists the ids too), and the app keeps showing that Safe's address as differing.

**A seal neither key made.** For each row id: (1) compare the Safe's address independently of La Caisse, with the address noted when the Safe was created or the one an owner reads out from their own Safe{Wallet}, opened directly; if it differs, stop and treat it as an incident. (2) If it is the same, clear the seal: `UPDATE "FundSafe" SET "addressSeal" = NULL WHERE id = '<row id>';`. The Safe turns amber. (3) An owner of the Safe or a fund OWNER presses "I compared this address" on the Safe's page, which reads the chain and writes a new seal.

**When it may be called.** Once a cell is sealed under the new key, a version of the app that holds only the old key can no longer decrypt it. So call the endpoint only when the release running with both keys (`APP_CRED_KEY=<new>`, `APP_CRED_KEY_PREVIOUS=<old>`) is live and the previous container has stopped, and only if no rollback to an old-key-only version is intended. From then on, the dual-key release is the rollback floor: never roll back below it.

## Database on the runner

**Required, not yet available.** PostgreSQL 17 runs as a service on the runner itself, outside the app containers: one cluster, and per app one database with one role that owns it (`lacaisse`, `lacaisse_staging`). The role is not a superuser and has no `BYPASSRLS`; it may create in schema `public` and use temporary tables; the time zone is UTC. The app needs no extension and no schema but `public`. The same role migrates and runs, because the tables have row-level security without policies and their owner is the one that sees the rows.

The containers reach it over the Docker bridge, port 5432, with a password (scram), and it is not reachable from outside the machine. The connection does not leave the machine and uses no TLS. `DATABASE_URL` holds the direct URL (no pooler); leave `DIRECT_URL` unset, and `DATABASE_CA_CERT` too.

**Connections.** `DATABASE_POOL_MAX` (1 to 50) sets the size of each container's pool, `DATABASE_CONNECT_TIMEOUT_MS` (1000 to 60000) how long it waits for a connection; unset or invalid leaves `pg`'s defaults (10 connections, no timeout). Two containers overlap during a switch, and the health probe, the release command and one-off commands connect too: two pools of 10 and those stay under 40 of the server's 100.

**Lockdown check.** `node release/check-db-lockdown.mjs` (`npm run db:check-lockdown` in a checkout; `--check` in the release command) only reads: exit 0 when the runtime role owns the app's tables or bypasses row-level security, 1 when it does not, 2 when a database cannot be reached.

## Releases and migrations

A release on the runner: build the image from the merged commit, dump the database, run the release command in a one-off container of the new image, start the new container, wait for the health path, switch traffic, stop the old container. **Required, not yet available:** the dump and the release command; today the runner starts the new container directly and runs nothing before it.

| | Release command in the app record |
|---|---|
| Production (migrate, then check) | `node release/release.mjs --check` |
| Staging (migrate, check, then the synthetic seed) | `node release/release.mjs --check --seed` |

It runs from `/app` with the app's variables. `--check` and `--seed` combine; the order is always migrate, check, seed, and the first step that fails ends the release with its exit code. `--check` runs the lockdown check (see "Database on the runner"). Exit 0 on success, 64 on an unknown argument; anything non-zero aborts the release before the new version starts, and the old one keeps serving. The migration URL is `DIRECT_URL`, else `DATABASE_URL` (an empty value counts as unset), resolved once and given to the engine as is (plus the TLS settings under "Database TLS"). `SIGTERM` / `SIGINT` (a runner timeout) are passed on to the running `migrate deploy`, which stops on its own terms; the release exits with its code and never starts a later step after a signal. **Required, not yet available:** a time limit of its own for the command (15 minutes by default), apart from the 90 s health limit.

**Compatibility rule.** Every migration must work with the previous release's code. The old version keeps serving while the migration runs and until traffic has switched, and a roll back puts the old program back, not the old data. So expand first (add tables, columns, indexes; keep what the running code reads and writes) and contract in a later release, once no running or rollback version uses the old shape.

**A failed migration.** The new version never starts. Prisma records the migration as failed and refuses further `migrate deploy` runs until it is resolved. Read the release log, find out what the migration left in the database, then either:

- resolve it with the Prisma CLI in the image, through the runner's one-off command: `node release/node_modules/prisma/build/index.js migrate resolve --rolled-back <migration> --config release/prisma.config.ts` after its changes are undone; or
- restore the dump taken before the release (see "Backups and restore").

The one-off command runs in the live image, which does not hold the files of a migration that never went live: `--rolled-back` works there, `--applied` does not (Prisma `P3017`, the migration is not found). For a migration that did complete, restore the dump instead.

**Automatic roll back stays off** for both apps: the runner must not put an older program in front of a changed database on its own.

**Try on staging first.** A release with a migration goes to `lacaisse-staging`, then to `lacaisse`.

### Synthetic seed (staging)

`--seed` runs `release/seed-staging.mjs`. The seed:
- refuses (exit 2, nothing written) unless `SEED_SYNTHETIC_OK=1`;
- needs `APP_CRED_KEY` (exit 1 without it, nothing written);
- skips (exit 0, one line "Synthetic seed skipped", nothing written) when the database holds any fund or any user it did not create (seeded funds have fixed ids, seeded users fixed `example.org` addresses). A fund or an account created by hand on staging therefore stops the seeding but not the deploys;
- is idempotent: a second run writes nothing, passwords included (a stored hash that already verifies is kept).
- removes passwords it set before: on a run with `SEED_STAFF_PASSWORD` (or `SEED_ADMIN_PASSWORD`) unset, the seeded staff (or the seeded admin) lose their credential account and their sessions, so an old password stops working. Only the seed's own `example.org` users are touched.

What the seed creates: three funds (`alpha.lacaisse.eu` and `beta.lacaisse.eu`, served at `alpha.<APP_DOMAIN>` and `beta.<APP_DOMAIN>`, and `caisse-gamma.example.org` as a custom domain value; alpha has member login on; beta's hosting subscription is left to accept, the others are waived), an OWNER and an OPERATOR per fund (`owner.alpha@example.org`, `operator.alpha@example.org`, and so on; password `SEED_STAFF_PASSWORD` when set), a platform admin (`platform-admin@example.org`, `User.globalRole` ADMIN; password `SEED_ADMIN_PASSWORD` when set, never the staff one), members with cards, spare cards, tiers and merchants. All names say "Synthetic" or "Test"; all addresses are under `example.org`. Each fund gets a fake Citizen Pay treasury id (so the crons pick it up in mock mode) and two encrypted cells (a fake API key and a freshly generated minter key that holds nothing), so a key rotation has something to re-encrypt.

## Crons

**Required, not yet available:** the runner calls the ten routes of `vercel.json`, with the same schedules (UTC). Each call is a `GET` to the live container with `Host` = the app's first domain and `Authorization: Bearer <CRON_SECRET>`. In the image (`DEPLOY_TARGET=container`) the routes run for real and require the bearer; on Vercel nothing changed.

There is one scheduler only, so the app has none of its own (two containers run during a switch). A path must never overlap itself, also not across a switch. Missed runs are not caught up. Also required from the runner and not yet available: an admin can pause and resume an app's crons; a new app starts paused, so that they never run against it while Vercel still runs them; each run is logged with its status and duration.

| Path (`/api/cron/…`) | Schedule | Timeout |
|---|---|---|
| `auth-exchange-cleanup` | `0 3 * * *` | 300 s |
| `citizenpay-operation-status` | `*/5 * * * *` | 300 s |
| `citizenpay-bank-sync` | `*/15 * * * *` | 300 s |
| `citizenpay-period-close` | `*/30 * * * *` | 300 s |
| `citizenpay-mint-retry` | `*/10 * * * *` | 300 s |
| `annotation-resolve` | `*/2 * * * *` | 300 s |
| `payment-reminders` | `0 6 1 * *` | 900 s (sends its emails one after the other inside the request) |
| `topups` | `* * * * *` | 300 s |
| `safe-sync` | `*/2 * * * *` | 300 s |
| `conversions` | `*/2 * * * *` | 300 s |

## Maintenance scripts

The image holds the recurring hand-run scripts as single files. **Required, not yet available:** the runner's one-off command, which runs one of them in a container of the live image with the app's variables, from `/app`, and returns its output and exit code. In a checkout the same scripts run with `npx tsx scripts/<name>.ts` and `DATABASE_URL` set.

| Command | What (usage and flags: the head of `scripts/<name>.ts`) |
|---|---|
| `node release/scripts/rotate-app-cred-key.mjs [--apply]` | re-encrypts rows under a new `APP_CRED_KEY`; dry run without `--apply` |
| `node release/scripts/waive-subscription.mjs [<domain\|id> \| --all] [--reason "…"] [--apply] [--confirm]` | lists or waives the hosting subscription of funds; `--all --apply` also needs `--confirm` |
| `node release/scripts/register-wallet-client.mjs [--dry]` | registers the wallet's OAuth client from the environment |
| `node release/scripts/sync-card-holders.mjs [--apply]` | replays the card holder sync to Citizen Pay; dry run without `--apply` |
| `node release/db-verify.mjs --source <url\|env:NAME> --target <url\|env:NAME>` | compares two databases, read only; exit 0 same, 1 different, 2 bad arguments, unreachable or one database on both sides |

## Backups and restore

- **Machine backup.** The daily Hetzner backup of the whole runner, database included. It must be switched on for the server, and it is up to a day old.
- **Dumps (required, not yet available).** The runner takes a `pg_dump -Fc` of each app's database before every release command and every night, and keeps 7 pre-release and 14 nightly dumps on the machine. An admin lists them and restores one into a fresh database, with the app and its crons stopped. A failed pre-release dump stops the release.
- **Moving the data from Supabase** is a one-time step with `scripts/db-move/move.sh` and `docker/db-verify.mjs`; the commands and their flags are in [scripts/db-move/README.md](../scripts/db-move/README.md).

**After restoring an older copy, keep the crons paused and reconcile first.** The database is then behind the chain and behind Citizen Pay, and what was done since the copy looks undone: unsent mints would be sent again, card top-ups minted again, deposits ingested again and period closes run again. Compare token operations, top-ups, deposits and allocation periods with the chain and Citizen Pay, correct the rows, and only then resume the crons.

## Celo for Safe accounts

Safe accounts can also exist on Celo ([safe-celo.md](./safe-celo.md)). Release steps, in this order:

1. **Alchemy**: enable Celo Mainnet for the app's key (`ALCHEMY_API_KEY`) and check on that network
   `eth_chainId` (42220), `alchemy_getAssetTransfers`, the largest `eth_getLogs` block range it
   allows (activation reads the Safe's history and halves its range on a refusal, 400 requests at
   most) and `eth_getProof` (without it the proof falls back to the logs alone).
2. **Relayer gas**: send about 5 CELO to the relayer address shown on the Accounts page (the
   "relayer" details; its CELO balance shows there once Celo is on for the fund). An activation needs
   gas x price x 1.5 in the relayer, and each Celo execution the same; the Celo account page warns under 1 CELO.
3. **Migrations, then deploy, then the same UPDATE again.** The old version keeps writing
   `FundDisplayToken` rows until it is replaced, with the default chain. After the deploy run once more,
   as in migration `20261217130100_celo_safes`:
   ```sql
   UPDATE "FundDisplayToken" AS t
   SET "chainId" = f."tokenChainId"
   FROM "Fund" AS f
   WHERE f."id" = t."fundId" AND t."chainId" = 100 AND t."chainId" <> f."tokenChainId";
   ```
   The `chainId = 100` line matters: after the deploy a Celo token (chain 42220) also differs from the
   fund's token chain, and without it the statement would move it to Gnosis, or abort on the unique index
   when the same address is listed on both chains (run on a scratch database with all migrations).
4. **Server-held founding keys**: for a Safe founded with server keys, switch Celo on for the fund
   (Settings, token tab) *before* those keys are replaced, or they are erased and the founders
   cannot approve.
5. **Confirm the Gnosis address first.** A Safe created before the address seal has none: an
   owner of the Safe or a fund OWNER confirms its address once on its Gnosis page (the amber
   notice, step-up) before it can be activated on Celo (`address_unconfirmed` until then). Safes
   La Caisse deploys from now on are sealed at creation.
6. **First activation** on a Safe that holds little. Compare owners and threshold on celoscan.io
   and in Safe{Wallet} (chain Celo), then send a small amount each way with real signatures.
   Only then the rest. Send nothing to the address on Celo before it is ACTIVE there.

**Rolling back the app** (checked in the code of `origin/main`, not run): that version knows neither
the status `ACTIVATING` nor Celo. Its Safe list reads every row of the fund with its status, so
**one `ACTIVATING` row (or a `MATCH_OWNERS` transaction) is enough to make the accounts page fail**; an
`ACTIVE` Celo row is listed as an account and its Safe{Wallet} link throws `unsupported_chain`
(no short name for chain 42220); Celo tokens show as Gnosis tokens. So **do not roll back past this
release once a Celo row exists**. If you must: switch Celo off for every fund, hide the rows with
`UPDATE "FundSafe" SET "archivedAt" = now() WHERE "chainId" = 42220 AND "archivedAt" IS NULL;` (the old list
skips archived rows) and delete the Celo tokens with `DELETE FROM "FundDisplayToken" WHERE "chainId" = 42220;`
(they can be added again). Roll forward again with `archivedAt = NULL` for those same rows (note which
ones the funds had archived themselves first).

**Switching Celo off** (Settings): it deletes accounts still activating; active ones and their
open changes stay, and held server keys are released at the next sync.

**A lost RPC answer or a stuck `DEPLOYING`**: the signed batch's hash is stored before it is sent, so
an unclear send keeps the account `DEPLOYING` (the page polls). The `safe-sync` cron (every 2 minutes)
resumes rows `DEPLOYING` for over 5 minutes (`resumeStuckActivations`): mined with success it finishes;
reverted or unknown, the chain decides (ours: finish; taken by someone else: blocked with
`celo_address_taken`; nothing of ours: back to `ACTIVATING`, "Try again" sends again, 5 sends at most).
`relayer_no_gas` means fund the relayer. A taken address cannot be recovered: do not use it.

## Environment

Set by the image (do not set them on the runner): `NODE_ENV=production`, `HOSTNAME=0.0.0.0`, `PORT=3000`, `DEPLOY_TARGET=container`, `NEXT_TELEMETRY_DISABLED=1`.

"Secret" = set as a secret variable of the app on the runner and nowhere else. A value has no line breaks. A change takes effect at the next release (**required, not yet available:** applying it without one). The runner sets no variable of its own, `PORT` included.

| Variable | Required | Secret | What |
|---|---|---|---|
| `DATABASE_URL` | yes | yes | Postgres URL for the app (and the release command when `DIRECT_URL` is unset) |
| `DIRECT_URL` | no | yes | Postgres URL for migrations only (Supabase's session pooler on Vercel); leave unset with a direct database |
| `DATABASE_POOL_MAX` | no | no | connections per container, 1 to 50; unset = `pg`'s default (10) |
| `DATABASE_CONNECT_TIMEOUT_MS` | no | no | wait for a connection, 1000 to 60000; unset = no timeout |
| `DATABASE_CA_CERT` | no | no | PEM of the database's CA; turns on verified TLS (above) |
| `APP_DOMAIN` | yes | no | the apex, e.g. `staging.lacaisse.eu` |
| `BETTER_AUTH_SECRET` | yes | yes | signs sessions and encrypts the OAuth signing keys |
| `APP_CRED_KEY` | yes | yes | 64 hex chars; encrypts secrets stored in rows, signs unsubscribe links |
| `APP_CRED_KEY_PREVIOUS` | no | yes | only during a key rotation |
| `CRON_SECRET` | yes | yes | bearer of the crons and of the two platform endpoints |
| `HOSTNAME_ASK_TOKEN` | with on-demand TLS | yes | at least 32 URL-safe characters (`openssl rand -hex 32`); accepts the token form of the hostname question; unset = bearer only |
| `CITIZENPAY_API_BASE_URL` | no | no | unset = in-process Citizen Pay mock |
| `CITIZENPAY_BUNDLER_URL` | no | no | 4337 bundler for mint and burn |
| `CITIZENPAY_DASHBOARD_URL` | no | no | default `https://my.citizenpay.xyz` |
| `CITIZENPAY_MERCHANT_ONBOARDING_URL` | no | no | link in the merchant approval email |
| `CITIZENPAY_REGISTER_CHAIN` | no | no | chain prefix for treasury registration, default `100` |
| `CITIZENPAY_TAP_BASE_URL` | no | no | wallet links in emails, default `https://tap.citizenpay.xyz` |
| `CITIZENPAY_API_AUDIENCE` | no | no | member login: the api's URL as token audience |
| `WALLET_OAUTH_CLIENT_SECRET` | no | yes | member login: the wallet's OAuth client secret |
| `WALLET_OAUTH_REDIRECT_URIS` | no | no | member login: replaces the default redirect URIs |
| `RESEND_API_KEY` | no | yes | unset = no email leaves (every send fails with a logged error) |
| `EMAIL_FROM` | no | no | sender address, needed with `RESEND_API_KEY` |
| `PLATFORM_BILLING_EMAIL` | no | no | where subscription notices go; unset = logged only |
| `ALCHEMY_API_KEY` | no | yes | Gnosis and Celo RPC and token reads (Celo Mainnet enabled for the app) |
| `SAFE_RELAYER_PRIVATE_KEY` | no | yes | Safe relayer; unset = Safe actions report "relayer not configured" |
| `SAFE_API_KEY` | no | yes | Safe Queue Service (and Transaction Service for Safe info) |
| `SAFE_QUEUE_SERVICE_URL` | no | no | override of the Safe Queue Service base (default `https://api.safe.global/queue`, both chains) |
| `SAFE_TX_SERVICE_URL` | no | no | override of the Transaction Service base (Gnosis only); now only for Safe info |
| `SAFE_TX_SERVICE_URL_CELO` | no | no | same for Celo (default: the public `celo` service) |
| `COW_API_URL` | no | no | override of the CoW orderbook base |
| `SIGNING_HOST` | no | no | the signing host, e.g. `sign.staging.lacaisse.eu`; unset = off (see "Signing host" below) |
| `CSP_REPORT_ONLY` | no | no | `1` = the script policy is only reported, not enforced (a restart applies it; framing stays enforced) |
| `GIT_COMMIT_SHA` | no | no | commit shown by the source link (Vercel uses `VERCEL_GIT_COMMIT_SHA`) |
| `SEED_SYNTHETIC_OK` | seed only | no | must be `1` for `--seed` |
| `SEED_STAFF_PASSWORD` | no | yes | password of the seeded fund staff (OWNER / OPERATOR); unset = they have none |
| `SEED_ADMIN_PASSWORD` | no | yes | password of the seeded platform admin; unset = it has none |
| `CRON_ALLOW_NONPROD` | no | no | not needed in the image |

**Staging leaves unset:** `CITIZENPAY_API_BASE_URL` (Citizen Pay mock mode), `RESEND_API_KEY` and `EMAIL_FROM` (email disabled), `CITIZENPAY_BUNDLER_URL`, `ALCHEMY_API_KEY`, `SAFE_RELAYER_PRIVATE_KEY`, `SAFE_API_KEY`, `WALLET_OAUTH_CLIENT_SECRET`, `CITIZENPAY_API_AUDIENCE`, `PLATFORM_BILLING_EMAIL`, `DIRECT_URL`. It sets `SEED_SYNTHETIC_OK=1` while its release command has `--seed`. Its secrets are its own, never production's.

## Signing host

Off until `SIGNING_HOST` is set. With it, Safe signing passkeys are registered and used only on that one host, which serves nothing but the signing pages, so that script on a fund host, the auth host or a custom domain cannot use a key registered there.

**Older keys.** A key registered before the switch (RP ID = the apex) keeps working, on the signing host. It has the protection of the signing host only once it has been replaced by a key for the signing host and the owner change has been executed on each Safe it owns; until then it stays bound to the apex, not to the signing host. The Safe page's Signers tab marks such owners "older key" while the host is on, so that everyone sees who still has to move.

- **Name.** A host directly below `APP_DOMAIN` (it must end in `.<APP_DOMAIN>`; `auth`, `www`, `api`, `admin` and `app` are refused): `sign.lacaisse.eu` in production, `sign.staging.lacaisse.eu` on staging. Lower case, no port, no scheme. A malformed value counts as unset. `sign` is reserved as a fund name, so no fund can own it.
- **DNS and certificate.** The name must resolve to the same edge as the apex and the fund hosts, with a certificate for exactly that name (a wildcard `*.<APP_DOMAIN>` covers it). With on-demand TLS, `GET /api/internal/hostname-allowed` answers 200 for it once the variable is set. The edge must pass the original `Host`, as for every other host. **Required, not yet available:** turning off the runner's own `/_am/` paths on this host.
- **What it serves** (`services/host/signing-paths.ts`): `/`, `/t/<transactionId>`, `/key/<fundId>`, `/auth/exchange`, `/auth/logout`, `GET /api/auth/get-session`, `GET /api/auth/passkey/generate-authenticate-options`, `POST /api/auth/passkey/verify-authentication` and Next's static assets. `/recover` is routed but has no page, so it is 404. Everything else is 404 there, the platform endpoints included: call `/api/health*`, `/api/internal/*` and `/api/maintenance/*` with another `Host`. Its own CSP (`default-src 'none'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Referrer-Policy: no-referrer`. It publishes no `/.well-known/webauthn`.
- **Login** is the normal hand-off: the auth host accepts the signing host as `return_to` and sends a one-time code to its `/auth/exchange`; the session and step-up proof there belong to that host only.
- **Never unset or change it once a signing key was registered with it.** New keys get the signing host as their WebAuthn RP ID (`FundPasskeySigner.rpId`); such a key works on that exact name only. Unset the variable or point it at another name and those keys can no longer sign anywhere in the app (they are refused with "signing_key_elsewhere"); their owners would have to replace them, which needs enough other owners' signatures to reach the threshold. If too few owners have a key outside the signing host, such as a hardware wallet, nobody can move the Safe's funds until the old name is back: keep such owners on every Safe with real funds. Older keys (RP ID = the apex) keep working on the signing host and, if it is unset again, on the fund hosts.

## Local run

`bash scripts/container-check.sh` does all of this by itself against a throwaway Postgres, with the runner's container settings, and removes what it started (`IMAGE=<tag>` checks an image already built). By hand:

```sh
docker build -t lacaisse-webapp .
docker network create lc
docker run -d --name lc-db --network lc -e POSTGRES_PASSWORD=<generated> -e POSTGRES_DB=lacaisse postgres:17
# env file outside the repository: DATABASE_URL, APP_DOMAIN=staging.lacaisse.eu,
# BETTER_AUTH_SECRET, APP_CRED_KEY, CRON_SECRET (fresh random values), SEED_SYNTHETIC_OK=1
docker run --rm --network lc --env-file <file> lacaisse-webapp node release/release.mjs --check --seed
docker run -d --name lc-web --network lc -p 127.0.0.1:3000:3000 --env-file <file> lacaisse-webapp
curl -H 'Host: alpha.staging.lacaisse.eu' -H 'X-Forwarded-Proto: https' http://127.0.0.1:3000/
```

The image always builds `https://` URLs without a port (`NODE_ENV=production`), so a browser on `localhost` follows redirects to hosts it cannot reach. Use `curl` with a `Host` header, or a local proxy that answers for those names.
