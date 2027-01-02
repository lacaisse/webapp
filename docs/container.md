# Running La Caisse on an Org Machine runner

Production and staging run as containers on a dedicated Org Machine runner, each with plain PostgreSQL 17 in a second container beside it. Production is the app `lacaisse` (`APP_DOMAIN=lacaisse.eu`), with the fixed domains `lacaisse.eu` and `sign.lacaisse.eu` and the wildcard `*.lacaisse.eu` with certificates on demand. Staging is the app `lacaisse-staging` (`APP_DOMAIN=staging.lacaisse.eu`), with `staging.lacaisse.eu` as its only fixed domain and the wildcard `*.staging.lacaisse.eu` with certificates on demand. In both, the auth host and the fund hosts come through the wildcard.

Vercel is no longer the production host. The code still builds there (`vercel.json`, the Vercel branch of `services/cron/guard.ts`, the `VERCEL_*` variables): this is kept for the way back and for preview-style deployments. After the production move in January 2027 the Vercel project is paused and the Supabase database kept untouched for about a week as the way back; after that both are retired.

Two apps of this repository on one runner:

| App | `APP_DOMAIN` | Port | Health path | `/data` | Database and login |
|---|---|---|---|---|---|
| `lacaisse-staging` | `staging.lacaisse.eu` | 3000 | `/api/health/ready` | no | `am_lacaisse_staging` |
| `lacaisse` | `lacaisse.eu` | 3000 | `/api/health/ready` | no | `am_lacaisse` |

Files: `.org-machine/app.yml` (the services the runner runs beside the app), `Dockerfile`, `.dockerignore`, `docker/release.mjs` (release command), `docker/db-verify.mjs` (database comparison), `docker/collect-deps.mjs` (build helper), `scripts/seed-staging.ts` (synthetic seed), `scripts/check-db-lockdown.mjs` (row-level security check), `scripts/container-check.sh` (builds the image and tries it under the runner's settings, on this machine only), `scripts/db-move/` (moving the data).

## The app record

Besides the repository, each app has a record on the runner, proposed by an Org Machine task and confirmed by an admin or the owner of the Org Machine agent that proposed it. Variables are set on the runner's page, never in the record.

| Field | `lacaisse-staging` | `lacaisse` |
|---|---|---|
| `domains` (1 to 10; the first is what health checks, scheduled calls and links use) | `staging.lacaisse.eu` first | `lacaisse.eu` first, then `sign.lacaisse.eu` |
| `wildcard` | `*.staging.lacaisse.eu` | `*.lacaisse.eu` |
| `port`, `health_path` | 3000, `/api/health/ready` | the same |
| `release_command` | `node release/release.mjs --check --seed` | `node release/release.mjs --check` |
| `stop_grace_s` (10 to 300, default 10) | 120 | 120 |
| `memory_mb` (256 to 8192, default 1024) | 2048 | 2048 |
| `services` | `db`, as in `.org-machine/app.yml` | the same |
| `crons` | the table under "Crons" | the same |
| `no_am_paths` | the signing host, if set | the signing host (`SIGNING_HOST=sign.lacaisse.eu` is set) |

`.org-machine/app.yml` serves the whole repository, so both apps declare the same services; each app runs its own container and volume of each. A release compares the file at the released commit with the confirmed record and ends before the build when they differ: after a change to the file, propose the record again and have it confirmed. A commit alone starts no new image.

## Known limits of the runner

- **Custom fund domains.** The wildcard covers names one label below it only. A fund's own domain must be one of the record's fixed domains. These are at most 10 and include the apex and, when set, the signing host (the wildcard serves the auth host), which leaves 9 for funds' own domains, 8 with a signing host. Each new one needs a record change and takes effect with a release (one of the commit that is already live is enough), not with the record change alone.
- **No copy off the runner.** Dumps are on the same disk as the database (see "Backups and restore").
- **Scheduled calls are not made up** after a reboot or a pause. The nightly reboot, when one is due, is tried from 04:00 to 06:00 UTC, and `payment-reminders` runs at 06:00 UTC on the 1st: check that run.
- **A release during the nightly dump** (after 02:30 UTC) is refused as busy: publish again.
- **A cut-off release command** (runner found in drift, blocked or its access cut) can leave a migration that is not transactional half applied. A server restart during a release command closes the release as unknown; an admin presses CHECK NOW before the next one.
- **A reboot can fall into a switch.** A release beyond its release command, a roll back, **Apply variables**, **Stop** and **Start** do not hold off the nightly reboot or an upgrade.
- **A pause cannot reach an unreachable runner**, which goes on calling until a sync reaches it or it reboots.
- **Proven systems.** Services were proven on arm64, Debian 13, with PostgreSQL 17; amd64 and other systems are not.

## Build

```sh
docker build -t lacaisse-webapp .
```

- **Where.** A release on the runner builds with `docker build --no-cache --pull` on a CI machine of the runner's CPU architecture.
- **Build arguments: none.** The app reads no `NEXT_PUBLIC_*` variable, so nothing is baked into the client bundle at build time. The runner passes none. (`NEXT_PUBLIC_APP_DOMAIN` is read by nothing.)
- **No secret and no database at build time.** `next build` only needs `DATABASE_URL` to be present: `services/db/prisma.ts` throws at import without it while Next collects route configuration. The Dockerfile sets a placeholder (`postgresql://build-placeholder@127.0.0.1:9/none`) for that one `RUN` only; nothing connects to it. No other variable is needed, and no environment value ends up in a prerendered page (checked by building with sentinel values and searching `.next/`).
- The build log shows 14 lines `BetterAuthError: You are using the default secret` while Next prerenders: Better Auth refuses to start without `BETTER_AUTH_SECRET`, Next drops those prerender attempts, and the route table is the same as a build with a secret. Nothing is wrong; the secret is a runtime variable.
- `NEXT_OUTPUT=standalone` is set by the Dockerfile only. Without it `next.config.ts` produces exactly the configuration Vercel builds (`next.config.test.ts`).
- Base image: `node:22-bookworm-slim`, pinned by the digest of its multi-arch index (linux/amd64 and linux/arm64). To refresh, run `docker buildx imagetools inspect node:22-bookworm-slim`, check both platforms are listed, and copy the top `Digest:` into the `NODE_IMAGE` default of the Dockerfile.
- Build egress: the npm registry, Debian's package mirror (`openssl`, `ca-certificates`) and `binaries.prisma.sh` (the `npm ci` postinstall of `@prisma/engines` downloads the migration engine for the build platform).
- The image runs as `node` (uid 1000). Application files belong to root and are read-only for the app; the only writable place is `/tmp`. `.next/cache` is a link to `/tmp`, so Next keeps optimized images in `/tmp/images`: the cache is lost when the container is replaced or restarted, and images are then made again on request. Next limits it to half of the space free when it starts (about 128 MB of the 256 MB tmpfs) and removes the least recently used images; what it holds counts towards the container's memory limit. No `.env` file is copied into any stage (`.dockerignore` excludes them).

## Run

| | |
|---|---|
| Port | `3000` (`PORT`), on `0.0.0.0` (`HOSTNAME`, set in the image) |
| Command | `node server.js` (Next's standalone server) |
| Liveness | `GET /api/health`: 200 `{"ok":true}`, no database |
| Readiness | `GET /api/health/ready`: 200 when the database answers `SELECT 1` within 2 s, 503 otherwise. The probe runs on its own connection (same URL and TLS), with a 2 s client-side bound on connecting and on the query, and is closed afterwards; concurrent checks share one probe, and a probe past its deadline is dropped so the next check starts fresh. This is the app's health path on the runner, which waits up to 90 s for a 2xx before it switches traffic |
| Stop | `SIGTERM`: Next stops accepting connections, finishes in-flight requests and pending `after()` callbacks, then exits with 143 |
| User | `node` (uid 1000) |

The runner starts the container with a read-only root file system, a 256 MB `tmpfs` on `/tmp`, all capabilities dropped, `no-new-privileges`, the record's memory limit (1 GB unless `memory_mb` says otherwise), at most 2 CPUs and 512 processes, and the port published on `127.0.0.1` only. An app with services also joins a network of its own, `am-<app>`, on which it reaches them. A release starts the new container, waits for it to be healthy, switches traffic and then stops the old one, so both run at the same time for a moment.

Both health paths answer on any `Host` (the proxy does not classify the host for them). `/api/health` exists everywhere. `/api/health/ready`, `/api/internal/hostname-allowed` and `/api/maintenance/reencrypt-app-cred` exist only in the image: without `DEPLOY_TARGET=container` (so on Vercel) they answer an empty 404.

**`after()` and shutdown.** Eight places schedule work after the response with Next's `after()`: the Citizen Pay pushes (`services/citizenpay/after-response.ts`: top-up URL, events webhook, treasury kind), `services/citizenpay/token-roles.ts`, the card holder syncs (`services/card/holder-sync.ts`, three), `services/card/publish-holder-name.ts`, `services/token-account/publish-name.ts` and the subscription emails (`services/fund-setup/admin-actions.ts`). Under the standalone server they run after the response is sent, and a `SIGTERM` waits for them: checked by accepting a subscription with a fake mail API that answers after 8 s and stopping the container right after the response; the email went out, the next log line was written, and the process exited (143) 8.2 s after the signal. An idle container stops in about 0.3 s. The runner's stop grace must leave room for the slowest of these: Citizen Pay calls time out after 15 s at most (3 s for the settings pushes), an email send has no timeout of its own, and a request can wait up to 120 s for a blockchain. A callback or request still running when the grace ends is cut by `SIGKILL`, as on Vercel when a function times out. The record therefore sets `stop_grace_s: 120` and `memory_mb: 2048` for these apps; both take effect in the next new container. The runner sets no proxy timeout below 150 s, so it does not cut a long request.

### Database TLS

`DATABASE_CA_CERT` (the PEM of the CA that signed the database's certificate) turns on TLS with full verification for every connection: the app's Prisma client (`services/db/tls.ts`), the migration engine and the seed. The chain must lead to that CA and the certificate must name the host of the URL (a DNS name or an IP address SAN). The URL's own `sslmode` and related parameters are replaced. A PEM flattened to one line with literal `\n` is accepted. A malformed URL fails with an error that carries no part of it. Without `DATABASE_CA_CERT`, the app uses the URL as is, exactly as on Vercel.

The runner's database is on the app's own network and is reached without TLS, so `DATABASE_CA_CERT` stays unset there.

Prisma's migration engine takes the CA as a file, so `release.mjs` writes it to a fresh private temporary directory (0700, file 0600), passes `sslmode=require&sslcert=<file>&sslaccept=strict` to the engine, and removes the directory when the migration ends. The engine on macOS cannot speak TLS 1.3; inside the image (Linux, OpenSSL 3) it can.

Without `sslaccept=strict`, Prisma's migration engine does not verify the server certificate at all, whatever `sslmode` says (`sslmode=verify-full` against a certificate from an unknown CA connects). So the release command never runs migrations over unverified TLS: with `DATABASE_CA_CERT` it verifies against that CA; without it, a URL whose `sslmode` is `require`, `verify-ca` or `verify-full` gets `sslaccept=strict` and is verified against the system roots (fails closed for a private CA). A URL without `sslmode`, or with `sslmode=disable`, is left alone (plain local Postgres).

### Behind the runner's edge

The app expects the edge to pass the original host: `Host` (and `X-Forwarded-Host`) = the name the browser asked for, and `X-Forwarded-Proto: https`. The connection from the edge is plain HTTP.

**Client address.** The in-memory per-IP attempt limiters (sign-up, member login, invite codes) key on `services/http/client-ip.ts`: the FIRST entry of `X-Forwarded-For`, else `X-Real-IP`, else one shared "unknown" bucket. The database limits on sign-in and account mails key on `services/auth/request-ip.ts`: the LAST entry of `X-Forwarded-For` (none = no per-address limit). The app trusts that header completely. So the edge must guarantee: every request reaching the app carries an `X-Forwarded-For` that the edge itself set to the address of the TCP peer it accepted, REPLACING (not appending to) any `X-Forwarded-For` the client sent. If the edge appended instead, a client could choose the first entry and dodge every limiter. Caddy does this by default as long as no `trusted_proxies` is configured; that also means no proxying CDN in front of the runner (every client would get the CDN's address). The container must not be reachable except through the edge (the runner publishes its port on `127.0.0.1` only).

Host handling does not depend on the scheme the request arrived with. `proxy.ts` classifies the host against `APP_DOMAIN`; absolute URLs (auth host, fund URLs, redirects, emails, Better Auth's base URL and trusted origins, the passkey RP ID) are built from `APP_DOMAIN` and `https` whenever `NODE_ENV=production` (always in the image). Session cookies stay host-only. A two-level `APP_DOMAIN` works: `acme.staging.lacaisse.eu` is the fund stored as `acme.lacaisse.eu`, and `a.b.staging.lacaisse.eu` is no fund.

### Domains and certificates

Production serves `lacaisse.eu`, `auth.lacaisse.eu`, the signing host, one subdomain per fund (created in the app at run time) and any custom domain a fund brings. The record holds 1 to 10 fixed domains and at most one wildcard domain; the apex is the first fixed domain, and `*.<APP_DOMAIN>` is the wildcard, which serves the auth host and every fund subdomain. The signing host is listed as a fixed domain too, so that `no_am_paths` can name it. Point the apex, `*.<APP_DOMAIN>` and every other listed name at the runner in DNS; a custom domain needs its owner to change theirs. The DNS of `lacaisse.eu` is hosted at Route 53: `lacaisse.eu` is an A record to the runner and `*.lacaisse.eu` a CNAME to `lacaisse.eu`.

The record's `wildcard_cert` chooses how the wildcard gets its certificates. The production app `lacaisse` is recorded with certificates on demand, like `lacaisse-staging`.

| | `on_demand` (the default) | `wildcard`, one certificate |
|---|---|---|
| DNS | the wildcard record to the runner | the wildcard record, and once a CNAME from `_acme-challenge.<APP_DOMAIN>` to the target the set-up card shows |
| New fund subdomains | a certificate per name at its first visit; Let's Encrypt issues at most 50 new certificates per registered domain per 7 days | no limit per subdomain |
| The app | is asked per name (below) | is not asked |
| First release | at once | refused until the certificate has arrived |

- **On demand.** The runner asks the app `GET /api/internal/hostname-allowed?hostname=<name>` with `Authorization: Bearer <CRON_SECRET>`; a 2xx within 5 s is yes. A release of a wildcard app without `CRON_SECRET` is refused. A new fund works without a release. The app is asked again after a restart of the runner's web server and when a certificate is due for renewal, so an app that is down then loses the name's HTTPS until it answers. Beyond the weekly limit a new name fails or hangs until a certificate can be issued: count the fund hosts before a cut-over.
- **One certificate.** The Org Machine server orders it, delivers it to the runner and renews it; its DNS zone must have been set up by an admin. The CNAME stays for every renewal. A CAA record on the domain, if there is one, must allow `letsencrypt.org`.

### Platform endpoints

Both exist only in the image (empty 404 without `DEPLOY_TARGET=container`). Both are guarded like the cron routes: `Authorization: Bearer <CRON_SECRET>` (compared in constant time), 401 on a wrong or missing bearer, 503 when `CRON_SECRET` is unset.

**`GET /api/internal/hostname-allowed?hostname=<lowercase fqdn>`** (on-demand TLS). Answers: 200 for `APP_DOMAIN`, `auth.<APP_DOMAIN>`, `<sub>.<APP_DOMAIN>` of an existing fund, a registered custom `Fund.domain`, and `SIGNING_HOST` while it is set. 404 for anything else, including reserved subdomains (`www`, `api`, `admin`, `app`, `sign` when no signing host is set), deeper names, and `*.lacaisse.eu` names on a non-production apex. 400 on missing, repeated or malformed input (upper case, a port, a trailing dot). Empty bodies. One unique-index lookup on `Fund.domain`, never a listing.

**The token form** is an option for a proxy that cannot send a header. The Org Machine runner sends the bearer and does not use it: `HOSTNAME_ASK_TOKEN` stays unset there. When it is set (at least 32 characters, URL-safe, e.g. `openssl rand -hex 32`; shorter counts as unset), `GET /api/internal/hostname-allowed?token=<value>&domain=<name>` without an `Authorization` header is accepted too. A request with an `Authorization` header is judged by the bearer alone. `domain` is another name for `hostname`, read only while the token is set; 400 when the two differ. The token is a secret: keep the URL that holds it out of logs (Caddy includes the configured ask URL in the error it writes when a name is refused). It is therefore a value of its own, separate from `CRON_SECRET`, that answers only whether a name is served.

**`POST /api/maintenance/reencrypt-app-cred`** (APP_CRED_KEY rotation, built on `scripts/lib/app-cred-rotation*.ts`, the same code as `scripts/rotate-app-cred-key.ts`). With `APP_CRED_KEY=<new>` and `APP_CRED_KEY_PREVIOUS=<old>` in the environment, each call re-encrypts at most 50 cells sealed under the previous key (with `APP_CRED_KEY_PRIMARY=previous` the direction is the other way: towards `APP_CRED_KEY_PREVIOUS`, see "Keys when moving hosts"), in one transaction, and answers 200 `{"done": <bool>, "reencrypted": <int>, "remaining": <int>, "skippedSeals": <int>}`. Call it until `done` is true; a call after that is a no-op (`{"done":true,"reencrypted":0,"remaining":0,"skippedSeals":0}`). Other answers mean "not done, read the app's log": 409 when a cell opens with neither key (nothing is written) or changed during the write (rolled back, call again), 500 when a key is malformed or `APP_CRED_KEY_PRIMARY` does not apply. The Safe address seals (`FundSafe.addressSeal`) count as cells: each is re-sealed under the new key. A seal that matches neither key does not stop the run: it is left as it is, counted in `skippedSeals` and logged with its row id (the CLI lists the ids too), and the app keeps showing that Safe's address as differing.

**A seal neither key made.** For each row id: (1) compare the Safe's address independently of La Caisse, with the address noted when the Safe was created or the one an owner reads out from their own Safe{Wallet}, opened directly; if it differs, stop and treat it as an incident. (2) If it is the same, clear the seal: `UPDATE "FundSafe" SET "addressSeal" = NULL WHERE id = '<row id>';`. The Safe turns amber. (3) An owner of the Safe or a fund OWNER presses "I compared this address" on the Safe's page, which reads the chain and writes a new seal.

**When it may be called.** Once a cell is sealed under the new key, a version of the app that holds only the old key can no longer decrypt it. So call the endpoint only when the release running with both keys (`APP_CRED_KEY=<new>`, `APP_CRED_KEY_PREVIOUS=<old>`) is live and the previous container has stopped, and only if no rollback to an old-key-only version is intended. From then on, the dual-key release is the rollback floor: never roll back below it.

## Database on the runner

The database is a service of the app, not software installed on the runner: `.org-machine/app.yml` declares `db` (`kind: postgres`, `image: postgres:17`, 1024 MB, 60 s stop grace), and it is confirmed with the app's record. It runs as one container per app with its own volume, on the app's internal network, with no published port. The app reaches it as host `db`. A release leaves it running unless a confirmed setting changed or a newer image of the tag waits; then it is changed after the dump, before the release command. A waiting newer image is thus applied at the next release, which restarts the database while the old version serves: a few seconds in which requests fail. A release does not upgrade across PostgreSQL major versions.

**`DATABASE_URL`** is made by the runner: `postgresql://am_<app>:<password>@db:5432/am_<app>`, with `-` in the app's name written as `_`. It cannot be set or deleted by hand, and a release is refused while the app still has one that was set by hand. Leave `DIRECT_URL` and `DATABASE_CA_CERT` unset. The URL has no parameters and the connection uses no TLS.

The login owns its database, is not a superuser, cannot create databases or logins, and may hold 80 connections of the server's 100. The time zone is UTC. The app needs no extension and no schema but `public`. The same login migrates and runs, because the tables have row-level security without policies and their owner is the one that sees the rows.

**Connections.** `DATABASE_POOL_MAX` (1 to 50) sets the size of each container's pool, `DATABASE_CONNECT_TIMEOUT_MS` (1000 to 60000) how long it waits for a connection; unset or invalid leaves `pg`'s defaults (10 connections, no timeout). Two containers overlap during a switch, and the health probe, the release command and one-off commands connect too: two pools of 10 and those stay well under the login's 80. A larger pool counts twice against the 80, so keep it at 30 or less.

**Lockdown check.** `node release/check-db-lockdown.mjs` (`npm run db:check-lockdown` in a checkout; `--check` in the release command) only reads: exit 0 when the runtime role owns the app's tables or bypasses row-level security, 1 when it does not, 2 when a database cannot be reached.

The app may start before its database answers after a reboot: readiness then says 503 until it does.

**Backups.** The hoster backs up the whole machine daily (up to a day of loss is accepted), the runner dumps the database before each release, and the runner's **Restore** brings a dump back ("[Backups and restore](#backups-and-restore)"). After restoring an older copy, keep the crons paused and reconcile first (same section).

### Moving an existing database here

This was used for the production move in January 2027 and stays as the way to do another move.

The runner's **Import** does it. It copies schema `public` only, without owners or grants, in one transaction, into an empty database.

1. Confirm the record with its `db` service and release once. This makes the database, and the release command makes the tables.
2. Stop everything that writes to the source, and **Stop** the app here.
3. **Empty…** (Containers tab), because the database already has tables.
4. **Import…** with the source URL, which is not stored. The source must be reachable from the runner (not in a private network), of PostgreSQL 17 or older, and at the migration state of the released commit. Use the session pooler's address, or a direct connection (which the runner may not reach when its address is IPv6 only), never the transaction pooler, and none of Prisma's parameters. End the URL in `?sslmode=require`. The import takes no certificate file (`sslrootcert`), so it cannot check the server's certificate (the comparison in step 5 does, with `verify-full` and the CA file), and `verify-full` or `verify-ca` fail here. Without `sslmode` the connection can fall back to an unencrypted one.
5. Compare, while the app is still stopped, with **Run a command** (Releases tab): `node release/db-verify.mjs --source env:SOURCE_URL --target env:DATABASE_URL`, with `SOURCE_URL` as the extra secret and the provider's CA file as the extra file, e.g. `ca.crt`; the source URL then ends in `?sslmode=verify-full&sslrootcert=/run/am-extra/ca.crt`. The warning that the target connection is not encrypted is expected. Then run `node release/check-db-lockdown.mjs` the same way. When the data comes from a host with other keys, the key check and the token key renewal of "Keys when moving hosts" follow here, before the start.
6. **Start** the app. The import paused its crons. Press **Resume** only after the comparison of step 5 has passed and the scheduled calls of the old side are switched off for good: never while both sides could run them.

Between the production app's first release and the DNS switch no certificate can be issued for its first domain. Org Machine's uptime check asks `https://<first domain>/api/health/ready` and needs a valid certificate, so it reports the app as down: switch the app's alerts off until the cut-over, and on again then.

`scripts/db-move/move.sh` stays for rehearsal and as the fallback ([scripts/db-move/README.md](../scripts/db-move/README.md)). It needs a target it can connect to; the runner's database has no published port, so it cannot write to that one from outside.

## Keys when moving hosts

This section was used for the production move from Vercel to the runner in January 2027 and stays as the record of how a move is done. On the runner, `APP_CRED_KEY_PREVIOUS`, `APP_CRED_KEY_PRIMARY` and `SAFE_RELAYER_SWEEP_TO` stay unset, so the code behind them is inert.

For moving the production data from Vercel to a runner when the old host's secret values cannot be read back. The runner gets its own values; what depends on an old value is moved over first, or renewed after the import.

### Variables

| Variable | On the runner |
|---|---|
| `APP_CRED_KEY` | a new key, which the stored values are moved to on Vercel before the move (below). No `APP_CRED_KEY_PREVIOUS`, no `APP_CRED_KEY_PRIMARY` |
| `BETTER_AUTH_SECRET` | a new value; renew the token signing keys after the import (below) |
| `CRON_SECRET` | a new value |
| `SAFE_RELAYER_PRIVATE_KEY` | a new key; the old relayer's balance is sent to its address (below) |
| `WALLET_OAUTH_CLIENT_SECRET` | unset (below) |
| `LETTERMINT_API_TOKEN` | a project API token from Lettermint (see "Switching email to Lettermint") |
| `RESEND_API_KEY` | until that switch: a new key from Resend; revoke the old one after the move |
| `ALCHEMY_API_KEY` | copied from Alchemy, or a new app; check its allowlist and that Celo Mainnet is on |
| `SAFE_API_KEY` | copied from Safe, or a new key |
| `APP_DOMAIN`, `SIGNING_HOST` | the same values as on Vercel: passkeys, the token issuer and links depend on them |
| `CITIZENPAY_*`, `EMAIL_FROM` and the other values that are not secret | the same as on Vercel. `CITIZENPAY_API_BASE_URL` unset means mock mode; `CITIZENPAY_API_AUDIENCE` is the value of the `OauthResource` row |
| `DATABASE_URL` | made by the runner. `DIRECT_URL`, `DATABASE_CA_CERT`, `HOSTNAME_ASK_TOKEN` and the `SEED_*` names stay unset |

### `APP_CRED_KEY`: move the stored values to the new key

`APP_CRED_KEY_PRIMARY` (not a secret) names the key that encrypts, seals and signs unsubscribe links: unset, empty or `current` for `APP_CRED_KEY`, `previous` for `APP_CRED_KEY_PREVIOUS`. Reading tries that key first, then the other one. `previous` takes effect only when `APP_CRED_KEY_PREVIOUS` is 64 hex characters and differs from `APP_CRED_KEY`; otherwise the default roles stay and the admin page names the problem instead of the counts.

The admin page is `/admin/credentials` on the apex, for a platform admin. It shows the name of the variable the values are moved to and how many cells and Safe address seals are on that key, remain, or fail. Running the re-encryption needs a recent re-authentication.

Make the new key with `openssl rand -hex 32` and store it in a password manager. The steps, on Vercel's Production variables:

| Step | Variables | What happens | Going back |
|---|---|---|---|
| S0 | `APP_CRED_KEY=<old>` | the starting point | |
| S1 | the same; deploy the version that has the admin page | no change in behaviour. The page targets `APP_CRED_KEY`, with nothing remaining or failed; note the counts | any |
| S2 | add `APP_CRED_KEY_PREVIOUS=<new>`, redeploy | the new key is accepted for reading only. Check that the unsubscribe link of a recent email still opens | any |
| S3 | add `APP_CRED_KEY_PRIMARY=previous`, redeploy | new cells, seals and links use the new key. The page targets `APP_CRED_KEY_PREVIOUS`, with the existing values remaining | remove `APP_CRED_KEY_PRIMARY`, redeploy (values under the new key stay readable) |
| S4 | the same | run the re-encryption until nothing remains or fails. It can be repeated, and a half-done mix is readable | remove `APP_CRED_KEY_PRIMARY`, redeploy, run again: the values move back |
| Move | the same | nothing remains on the page; import; on the runner, with `APP_CRED_KEY=<new>` only, `--verify` exits 0 | Vercel still reads everything |

Rules:

1. A deployment made before S2 cannot read values written with the new key. After S3, no Instant Rollback to a deployment older than S2; redeploying an older commit is fine.
2. After S3, never change `APP_CRED_KEY_PREVIOUS`. To replace a wrong new key, undo as in the S4 row, then start again at S2.
3. If `APP_CRED_KEY_PREVIOUS` is already set before S2, the page must show nothing remaining and nothing failed before it is replaced.
4. Run no hand script against the production database between S3 and the move: the scripts read `APP_CRED_KEY`.
5. Only `--verify` after a rehearsal import shows that the runner has the same new key as Vercel.

Unsubscribe links in emails sent before S3 are signed with the old key and no longer open after the move.

The key check on the runner, with **Run a command**:

```sh
node release/scripts/rotate-app-cred-key.mjs --verify
```

It needs `DATABASE_URL` and `APP_CRED_KEY` only, writes nothing, and exits 0 only when every cell and every Safe address seal opens with that key; otherwise it lists the row ids. The printed "open" count must equal the "On the target key" count read on the admin page just before the old host is stopped: an empty database also exits 0.

### `BETTER_AUTH_SECRET`: a new value

The database holds the token signing keys (`Jwks`) encrypted under this secret. After the import, and before the app receives its first request, run:

```sh
node release/scripts/renew-token-keys.mjs --apply
```

Without `--apply` it only prints counts: the live `Jwks` rows and the `OauthResource` rows with a `signingKeyId`. With it, the live keys expire and a new one is made at the next signing; the old public keys stay published for 30 days. The count of `OauthResource` rows with a `signingKeyId` must be 0: a resource with a key of its own is not renewed by this command. The source database is not touched.

Every browser session signs in again (passkeys and passwords are unchanged), a login or passkey prompt in progress starts over, and an email verification link from the last 24 hours has to be requested again. Refresh tokens, client secrets and consents stay valid when the keys are renewed before the first request.

### The relayer: send its balance to the new one

The runner's relayer is a new key. Its address, printed with **Run a command** once the app is published there:

```sh
node release/scripts/relayer-address.mjs
```

On Vercel, set `SAFE_RELAYER_SWEEP_TO` to that address, in its checksummed (mixed-case) form, and redeploy. While the variable is set, the admin page also shows, for Gnosis and Celo, the sending and receiving addresses, the balance, the fee and the amount. The amount is the balance less the fee, and on Celo less 0.01 CELO kept back. Sending needs a recent re-authentication, asks for confirmation and handles one chain at a time.

The page refuses to send when:

- the variable is not a checksummed address, is the zero address or the current relayer, or has code on that chain, or no relayer is configured;
- a Safe deployment (`DEPLOYING`), a Safe transaction (`EXECUTING`) or a conversion (`PROPOSED`, `READY`, `FILLING`) is in progress;
- the relayer has a pending transaction on that chain;
- less than 0.001 would be sent or the fee is above 0.05 (both in xDAI or CELO), the chain cannot be read, or the addresses differ from the ones shown.

Safes waiting for activation and pending Safe transactions are shown as a notice only: they continue on the runner.

When a transaction was sent but its receipt did not arrive, or it did not succeed, the answer carries the transaction hash: look it up on the explorer before sending again.

Send during the move, after the old host's scheduled calls are switched off and the page shows no work in progress, and before the old host is stopped and the database imported (the page needs the Vercel deployment and the production host name). After the transfer, Safe deployment, signer deployment, execution and Celo activation fail on the old host; it is stopped next in any case. To go back, send gas from the new relayer to the old address, above the warning levels (0.05 xDAI, 1 CELO).

### The wallet's client secret

Leave `WALLET_OAUTH_CLIENT_SECRET` unset on the runner while member login is not in use: the stored hash moves with the database, and a value set here replaces it. `CITIZENPAY_API_AUDIENCE` applies without it. When member login starts, set the same secret here and in the wallet.

### Order of the move

1. Before: S1 to S4 on Vercel. Enter the variables on the runner, publish, note the new relayer's address, and rehearse an import (`--verify` exits 0), then empty the database again. Set `SAFE_RELAYER_SWEEP_TO` on Vercel and redeploy.
2. Nothing remains on the admin page. Switch off the scheduled calls on Vercel and wait until the page shows no work in progress. If work stays in progress, switch the calls on again until it clears (the calls finish that work), then off.
3. Send the relayer's balance on Vercel, Gnosis then Celo, and check both transactions.
4. Read the "On the target key" count on the admin page (`--verify` must equal it). Then stop the old host (pause the Vercel project), so that nothing writes to the old database any more.
5. Import, then compare the databases ("Moving an existing database here"). Compare before the next step, which changes rows.
6. On the runner: `--verify`, then `renew-token-keys.mjs --apply`. Then start the app.
7. Point DNS at the runner. Sign in, check on the Accounts page the relayer's balance on both chains (add gas if it is under the warning levels), send one test email, then resume the crons.
8. Once there is no way back: remove Vercel's variables and project, and revoke the old Resend key.

**Going back** also means starting the old host again and switching its scheduled calls on, with the runner's crons paused first.

**DNS.** Before a DNS cut-over, check which name servers the registry delegates the domain to (`dig NS <domain> @<a server of the TLD>`): records changed in a zone that is not the delegated one have no effect. Fixed domains whose certificate attempts failed before DNS pointed at the runner get their certificate only at a later retry (this can take about half an hour); wildcard hosts get theirs at the first visit.

## Releases and migrations

A release goes through Org Machine: the change is merged to `main` on its git machine and published to the runner. A release on the runner, in this order: check `.org-machine/app.yml` against the confirmed record; build the image from the merged commit; make the missing services and start the stopped ones; dump the database (kind `pre`, with or without a release command); change the services that need it; run the release command; start the new container, wait for the health path, switch traffic, stop the old container. A step that fails ends the release and the old version keeps serving. A changed service stays changed when a later step fails.

| | `release_command` in the app record |
|---|---|
| Production (migrate, then check) | `node release/release.mjs --check` |
| Staging (migrate, check, then the synthetic seed) | `node release/release.mjs --check --seed` |

It runs once, in a container of the new image with the app's variables, on the app's network, from the image's working directory `/app`, with the app's memory limit and no port. There is no shell: the line is split into the program and its arguments; quotes work, while pipes, redirections, `&&`, `;`, unquoted `$`, globs and `VAR=value` prefixes are refused (use `sh -c '...'` for shell syntax; the commands above need none). Its time limit is 15 minutes unless `release_timeout_s` (60 to 7200) says otherwise, apart from the health wait and the release's own limit. `--check` and `--seed` combine; the order is always migrate, check, seed, and the first step that fails ends the release with its exit code. `--check` runs the lockdown check (see "Database on the runner"). Exit 0 on success, 64 on an unknown argument. The migration URL is `DIRECT_URL`, else `DATABASE_URL` (an empty value counts as unset), resolved once and given to the engine as is (plus the TLS settings under "Database TLS"). `SIGTERM` / `SIGINT` are passed on to the running `migrate deploy`, which stops on its own terms; the release exits with its code and never starts a later step after a signal. The output goes to the publishing task, and admins see it on the app's **Releases** tab.

**Compatibility rule.** Every migration must work with the previous release's code. The old version keeps serving while the migration runs and until traffic has switched, and a roll back puts the old program back, not the old data. So expand first (add tables, columns, indexes; keep what the running code reads and writes) and contract in a later release, once no running or rollback version uses the old shape.

**A failed migration.** The new version never starts. Prisma records the migration as failed and refuses further `migrate deploy` runs until it is resolved. Read the release log, find out what the migration left in the database, then either:

- resolve it with the Prisma CLI in the image, through **Run a command**: `node release/node_modules/prisma/build/index.js migrate resolve --rolled-back <migration> --config release/prisma.config.ts` after its changes are undone; or
- restore the `pre` dump taken before the release (see "Backups and restore"). It does not come back by itself.

**Run a command** runs in the live image (it needs a release that is live), which does not hold the files of a migration that never went live: `--rolled-back` works there, `--applied` does not (Prisma `P3017`, the migration is not found). For a migration that did complete, restore the dump instead.

**Roll back** puts the previous program back; it runs no release command and touches no data. **Automatic roll back** is switched off by the runner for an app with a database and cannot be switched on.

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

The runner calls the ten routes of `vercel.json`, with the same schedules (UTC), from the `crons` list of the app record: `{"path": "/api/cron/topups", "schedule": "* * * * *", "timeout_s": 300}` (at most 20 paths; `timeout_s` 1 to 900, default 300). The runner does not read `vercel.json`: a change there goes into the record too, and the calls follow the record of the last release that went live. Each call is a `GET` sent on the runner straight to the live container, with `Host` = the app's first domain (so the first domain is `APP_DOMAIN`), `Authorization: Bearer <CRON_SECRET>`, plain HTTP and no `X-Forwarded-*` headers. Only a 2xx answer is a success; a redirect is a failure. In the image (`DEPLOY_TARGET=container`) the routes run for real and require the bearer; a Vercel deployment behaves as before.

There is one scheduler only, so the app has none of its own (two containers run during a switch). A path never runs twice at once, also not across a switch: a call that is due while the last one still runs is skipped. A call that exceeds its `timeout_s` ends and frees the path while the app may still be working. Missed calls are not made up.

A new app starts **paused**, so that the calls never run against it while another host still runs them. After a move, press **Resume** only when the comparison of the two databases has passed and the old side's scheduled calls are switched off for good: never while both sides could run them. The runner also pauses them after a restore, an import or an empty of the database, and for every app when the runner comes back with an older disk. Admins pause and resume on the app's **Crons** tab (**Resume** needs `CRON_SECRET`), which shows each path's last run, answer and duration; failing calls open an incident.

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

The image holds the recurring hand-run scripts as single files. An admin runs one on the runner with **Run a command** (the app's **Releases** tab): a container of the live image, with the app's variables, on the app's network, whether the app serves or is stopped. It has no shell and the quoting rules of the release command, takes one extra secret variable and one extra file of at most 64 KiB (at `/run/am-extra/<name>`) for that run, may run 15 minutes unless set otherwise (at most 2 hours), and cannot be cancelled; a release waits until it ends. In a checkout the same scripts run with `npx tsx scripts/<name>.ts` and `DATABASE_URL` set.

| Command | What (usage and flags: the head of `scripts/<name>.ts`) |
|---|---|
| `node release/scripts/rotate-app-cred-key.mjs [--apply \| --verify]` | re-encrypts rows under a new `APP_CRED_KEY`; dry run without `--apply`. `--verify` checks every row against `APP_CRED_KEY` alone and writes nothing |
| `node release/scripts/renew-token-keys.mjs [--apply]` | expires the token signing keys after a new `BETTER_AUTH_SECRET`; dry run without `--apply` |
| `node release/scripts/relayer-address.mjs` | prints the address of `SAFE_RELAYER_PRIVATE_KEY` |
| `node release/scripts/waive-subscription.mjs [<domain\|id> \| --all] [--reason "…"] [--apply] [--confirm]` | lists or waives the hosting subscription of funds; `--all --apply` also needs `--confirm` |
| `node release/scripts/register-wallet-client.mjs [--dry]` | registers the wallet's OAuth client from the environment |
| `node release/scripts/sync-card-holders.mjs [--apply]` | replays the card holder sync to Citizen Pay; dry run without `--apply` |
| `node release/db-verify.mjs --source <url\|env:NAME> --target <url\|env:NAME>` | compares two databases, read only; exit 0 same, 1 different, 2 bad arguments, unreachable or one database on both sides |

## Backups and restore

- **Machine backup.** The daily Hetzner backup of the whole runner, database included. It is switched on for the server, and it is up to a day old (that much loss is accepted). It is the only copy off the runner.
- **Dumps.** The runner dumps each app's database before every release and every night after 02:30 UTC, keeping 7 pre-release and 14 nightly ones; **Dump now** keeps 5 more, and a restore or an empty makes a `safety` dump first (3 kept). A failed pre-release dump stops the release. They are on the runner's disk only.
- **Restore** (Containers tab, admins): **Stop** the app, pick a dump and type the database's name. It is all or nothing, and the app stays stopped until **Start**.
- **Moving the data from Supabase** was a one-time step: see "Moving an existing database here".

**After restoring an older copy, keep the crons paused and reconcile first.** The runner pauses them; do not press **Resume** yet. The database is then behind the chain and behind Citizen Pay, and what was done since the copy looks undone: unsent mints would be sent again, card top-ups minted again, deposits ingested again and period closes run again. Compare token operations, top-ups, deposits and allocation periods with the chain and Citizen Pay, correct the rows, and only then resume the crons.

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

"Secret" = set as a secret variable of the app on the runner and nowhere else. A value has no line breaks. A change takes effect when an admin presses **Apply variables** (the live version starts again with today's values; no build, no release command, no dump), or else at the next release that starts a new container. The runner itself sets `DATABASE_URL` and `GIT_COMMIT_SHA`, not `PORT`.

| Variable | Required | Secret | What |
|---|---|---|---|
| `DATABASE_URL` | yes | yes | Postgres URL for the app (and the release command when `DIRECT_URL` is unset); made by the runner, do not set it there |
| `DIRECT_URL` | no | yes | Postgres URL for migrations only, for a database behind a pooler; unset on the runner and with any direct database |
| `DATABASE_POOL_MAX` | no | no | connections per container, 1 to 50; unset = `pg`'s default (10) |
| `DATABASE_CONNECT_TIMEOUT_MS` | no | no | wait for a connection, 1000 to 60000; unset = no timeout |
| `DATABASE_CA_CERT` | no | no | PEM of the database's CA; turns on verified TLS (above) |
| `APP_DOMAIN` | yes | no | the apex, e.g. `staging.lacaisse.eu` |
| `BETTER_AUTH_SECRET` | yes | yes | signs sessions and encrypts the OAuth signing keys |
| `APP_CRED_KEY` | yes | yes | 64 hex chars; encrypts secrets stored in rows, signs unsubscribe links |
| `APP_CRED_KEY_PREVIOUS` | no | yes | only during a key rotation |
| `APP_CRED_KEY_PRIMARY` | no | no | `previous` = `APP_CRED_KEY_PREVIOUS` writes ("Keys when moving hosts"); leave it unset on the runner |
| `CRON_SECRET` | yes | yes | bearer of the crons, of the two platform endpoints and of the runner's hostname question |
| `HOSTNAME_ASK_TOKEN` | no | yes | only for a proxy that cannot send a header; not used by the Org Machine runner, leave it unset there; at least 32 URL-safe characters |
| `CITIZENPAY_API_BASE_URL` | no | no | unset = in-process Citizen Pay mock |
| `CITIZENPAY_BUNDLER_URL` | no | no | 4337 bundler for mint and burn |
| `CITIZENPAY_DASHBOARD_URL` | no | no | default `https://my.citizenpay.xyz` |
| `CITIZENPAY_MERCHANT_ONBOARDING_URL` | no | no | link in the merchant approval email |
| `CITIZENPAY_REGISTER_CHAIN` | no | no | chain prefix for treasury registration, default `100` |
| `CITIZENPAY_TAP_BASE_URL` | no | no | wallet links in emails, default `https://tap.citizenpay.xyz` |
| `CITIZENPAY_API_AUDIENCE` | no | no | member login: the api's URL as token audience (applies with or without the wallet's secret) |
| `WALLET_OAUTH_CLIENT_SECRET` | no | yes | member login: the wallet's OAuth client secret |
| `WALLET_OAUTH_REDIRECT_URIS` | no | no | member login: replaces the default redirect URIs |
| `LETTERMINT_API_TOKEN` | no | yes | email: a Lettermint **project** API token (starts with `lm_`), set only in the runner's variables; unset = `RESEND_API_KEY` is used |
| `LETTERMINT_BASE_URL` | no | no | override of the Lettermint API base, for tests (default `https://api.lettermint.co/v1`) |
| `RESEND_API_KEY` | no | yes | temporary, removed after the switch to Lettermint; only used while `LETTERMINT_API_TOKEN` is unset. Both unset = no email leaves (every send fails with a logged error) |
| `EMAIL_FROM` | no | no | sender address, needed to send email |
| `PLATFORM_BILLING_EMAIL` | no | no | where subscription notices go; unset = logged only |
| `ALCHEMY_API_KEY` | no | yes | Gnosis and Celo RPC and token reads (Celo Mainnet enabled for the app) |
| `SAFE_RELAYER_PRIVATE_KEY` | no | yes | Safe relayer; unset = Safe actions report "relayer not configured" |
| `SAFE_RELAYER_SWEEP_TO` | no | no | address the relayer's balance can be sent to when moving hosts; leave it unset on the runner |
| `SAFE_API_KEY` | no | yes | Safe Queue Service (and Transaction Service for Safe info) |
| `SAFE_QUEUE_SERVICE_URL` | no | no | override of the Safe Queue Service base (default `https://api.safe.global/queue`, both chains) |
| `SAFE_TX_SERVICE_URL` | no | no | override of the Transaction Service base (Gnosis only); now only for Safe info |
| `SAFE_TX_SERVICE_URL_CELO` | no | no | same for Celo (default: the public `celo` service) |
| `COW_API_URL` | no | no | override of the CoW orderbook base |
| `SIGNING_HOST` | no | no | the signing host, e.g. `sign.staging.lacaisse.eu`; unset = off (see "Signing host" below); production has `sign.lacaisse.eu` |
| `CSP_REPORT_ONLY` | no | no | `1` = the script policy is only reported, not enforced (a restart applies it; framing stays enforced) |
| `GIT_COMMIT_SHA` | no | no | commit shown by the source link; the runner sets it to the released commit (a variable of that name wins); Vercel uses `VERCEL_GIT_COMMIT_SHA` |
| `SEED_SYNTHETIC_OK` | seed only | no | must be `1` for `--seed` |
| `SEED_STAFF_PASSWORD` | no | yes | password of the seeded fund staff (OWNER / OPERATOR); unset = they have none |
| `SEED_ADMIN_PASSWORD` | no | yes | password of the seeded platform admin; unset = it has none |
| `CRON_ALLOW_NONPROD` | no | no | not needed in the image |

**Staging leaves unset:** `CITIZENPAY_API_BASE_URL` (Citizen Pay mock mode), `LETTERMINT_API_TOKEN`, `RESEND_API_KEY` and `EMAIL_FROM` (email disabled, until "Switching email to Lettermint"), `CITIZENPAY_BUNDLER_URL`, `ALCHEMY_API_KEY`, `SAFE_RELAYER_PRIVATE_KEY`, `SAFE_API_KEY`, `WALLET_OAUTH_CLIENT_SECRET`, `CITIZENPAY_API_AUDIENCE`, `PLATFORM_BILLING_EMAIL`, `DIRECT_URL`. It sets `SEED_SYNTHETIC_OK=1` while its release command has `--seed`. Its secrets are its own, never production's.

## Switching email to Lettermint

The app sends through Lettermint when `LETTERMINT_API_TOKEN` is set and through Resend while it is not, so a release can go out before the account exists. The steps, in order (Lettermint's dashboard unless said otherwise):

1. **Account.** Create the team and one project per environment (production, staging). More than one project or domain, and Sandbox, need a paid plan.
2. **Domains.** Add the domain of `EMAIL_FROM` and the domain of every fund's own sender address. An email from a domain that is not verified fails. To list the funds' domains:

   ```sql
   SELECT DISTINCT lower(split_part("senderEmail", '@', 2)) AS domain
   FROM "Fund" WHERE "senderEmail" IS NOT NULL ORDER BY 1;
   ```

   Add each domain's DNS records in its zone (Route 53 for ours; a fund that manages its own domain adds them there):
   - DKIM: two CNAMEs, `<prefix>1._domainkey` and `<prefix>2._domainkey`, with the targets the dashboard shows;
   - Return-Path: CNAME `lm-bounces.<domain>` to `bounces.lmta.net`;
   - DMARC: a policy must exist (`p=none` is enough) and must not have `aspf=s` at the first verification.

   Leave `resend._domainkey` and Resend's other records in place until Resend is retired.
3. **Approval.** Fill in the compliance form, which appears after the first domain verifies. Until it is approved only team members and the `lettermint.dev` test addresses can be mailed; other recipients are refused (422).
4. **Data processing agreement.** Sign it on the Compliance page.
5. **Suppressions.** Export Resend's suppression list and import the CSV in Lettermint at team scope, or add the addresses with `POST /v1/suppressions` and a team token. Do this before production sends, so that addresses that bounced or complained are not mailed again.
6. **Staging.** Create a project API token (`lm_…`) for the staging project and set `LETTERMINT_API_TOKEN` and `EMAIL_FROM` in the staging app's variables. Send to `ok@lettermint.dev`, `hardbounce@lettermint.dev` and one real address of your own, and check each in Lettermint and on the fund's Emails page.
7. **Production.** The same with the production project's token, then send one test email from a fund with its own sender address and one without.
8. **Retire Resend** once production is confirmed on Lettermint: remove `RESEND_API_KEY` from the variables, revoke the key, remove Resend's DNS records and the Resend line of the privacy notice. A follow-up change removes the fallback code.

To switch back before step 8, unset `LETTERMINT_API_TOKEN`.

Webhooks: the app has none and needs none. Lettermint itself stops sending to addresses that hard-bounced or complained.

## Signing host

Off until `SIGNING_HOST` is set. With it, Safe signing passkeys are registered and used only on that one host, which serves nothing but the signing pages, so that script on a fund host, the auth host or a custom domain cannot use a key registered there.

**Older keys.** A key registered before the switch (RP ID = the apex) keeps working, on the signing host. It has the protection of the signing host only once it has been replaced by a key for the signing host and the owner change has been executed on each Safe it owns; until then it stays bound to the apex, not to the signing host. The Safe page's Signers tab marks such owners "older key" while the host is on, so that everyone sees who still has to move.

- **Name.** A host directly below `APP_DOMAIN` (it must end in `.<APP_DOMAIN>`; `auth`, `www`, `api`, `admin` and `app` are refused): `sign.lacaisse.eu` in production, `sign.staging.lacaisse.eu` on staging. Lower case, no port, no scheme. A malformed value counts as unset. `sign` is reserved as a fund name, so no fund can own it.
- **DNS and certificate.** The name must resolve to the same edge as the apex and the fund hosts, with a certificate for exactly that name (a wildcard `*.<APP_DOMAIN>` covers it). With on-demand TLS, `GET /api/internal/hostname-allowed` answers 200 for it once the variable is set. The edge must pass the original `Host`, as for every other host. The record's `no_am_paths` names this host, so that the app and not the runner answers the `/_am/` paths there; it takes effect at the next release.
- **What it serves** (`services/host/signing-paths.ts`): `/`, `/t/<transactionId>`, `/key/<fundId>`, `/auth/exchange`, `/auth/logout`, `GET /api/auth/get-session`, `GET /api/auth/passkey/generate-authenticate-options`, `POST /api/auth/passkey/verify-authentication` and Next's static assets. `/recover` is routed but has no page, so it is 404. Everything else is 404 there, the platform endpoints included: call `/api/health*`, `/api/internal/*` and `/api/maintenance/*` with another `Host`. Its own CSP (`default-src 'none'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Referrer-Policy: no-referrer`. It publishes no `/.well-known/webauthn`.
- **Login** is the normal hand-off: the auth host accepts the signing host as `return_to` and sends a one-time code to its `/auth/exchange`; the session and step-up proof there belong to that host only.
- **Never unset or change it once a signing key was registered with it.** New keys get the signing host as their WebAuthn RP ID (`FundPasskeySigner.rpId`); such a key works on that exact name only. Unset the variable or point it at another name and those keys can no longer sign anywhere in the app (they are refused with "signing_key_elsewhere"); their owners would have to replace them, which needs enough other owners' signatures to reach the threshold. If too few owners have a key outside the signing host, such as a hardware wallet, nobody can move the Safe's funds until the old name is back: keep such owners on every Safe with real funds. Older keys (RP ID = the apex) keep working on the signing host and, if it is unset again, on the fund hosts.

## Local run

`bash scripts/container-check.sh` does all of this by itself against a throwaway Postgres, with the runner's container settings, requests an optimized image twice (a miss, then a hit), and removes what it started (`IMAGE=<tag>` checks an image already built). By hand:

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
