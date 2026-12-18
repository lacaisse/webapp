# Running La Caisse as a container

Production runs on Vercel and does not use anything in this document. This is how the same code runs as a container on Citizen Pay's self-hosted platform (builder, runner, lockbox). Staging (`APP_DOMAIN=staging.lacaisse.eu`) is the first user.

Files: `Dockerfile`, `.dockerignore`, `docker/release.mjs` (release command), `docker/collect-deps.mjs` (build helper), `scripts/seed-staging.ts` (synthetic seed).

## Build

```sh
docker build -t lacaisse-webapp .
```

- **Build arguments: none.** The app reads no `NEXT_PUBLIC_*` variable, so nothing is baked into the client bundle at build time. The builder entry for this repository has an empty `build_args`. (`NEXT_PUBLIC_APP_DOMAIN` is read by nothing.)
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
| Readiness | `GET /api/health/ready`: 200 when the database answers `SELECT 1` within 2 s, 503 otherwise. The probe runs on its own connection (same URL and TLS), with a 2 s client-side bound on connecting and on the query, and is closed afterwards; concurrent checks share one probe, and a probe past its deadline is dropped so the next check starts fresh. Use this one for the runner's `health.path` |
| Stop | `SIGTERM`: Next stops accepting connections, finishes in-flight requests and pending `after()` callbacks, then exits with 143 |
| User | `node` (uid 1000) |

Both health paths answer on any `Host` (the proxy does not classify the host for them). `/api/health` exists everywhere. `/api/health/ready`, `/api/internal/hostname-allowed` and `/api/maintenance/reencrypt-app-cred` exist only in the image: without `DEPLOY_TARGET=container` (so on Vercel) they answer an empty 404.

**`after()` and shutdown.** Eight places schedule work after the response with Next's `after()`: the Citizen Pay pushes (`services/citizenpay/after-response.ts`: top-up URL, events webhook, treasury kind), `services/citizenpay/token-roles.ts`, the card holder syncs (`services/card/holder-sync.ts`, three), `services/card/publish-holder-name.ts`, `services/token-account/publish-name.ts` and the subscription emails (`services/fund-setup/admin-actions.ts`). Under the standalone server they run after the response is sent, and a `SIGTERM` waits for them: checked by accepting a subscription with a fake mail API that answers after 8 s and stopping the container right after the response; the email went out, the next log line was written, and the process exited (143) 8.2 s after the signal. An idle container stops in about 0.3 s. Give the runner's `drain` room for the slowest of these: Citizen Pay calls time out after 15 s at most (3 s for the settings pushes), an email send has no timeout of its own. The default 30 s covers the usual case; a callback still running when `drain` ends is cut by `SIGKILL`, as on Vercel when a function times out.

### Release command

The runner runs one of these in a one-off container from the new image, with the deployment's environment, before the new version takes traffic:

| | argv |
|---|---|
| Migrations only | `["node", "release/release.mjs"]` |
| Migrations, then the synthetic seed (staging) | `["node", "release/release.mjs", "--seed"]` |

Exit 0 on success. Non-zero aborts the deploy. The migration URL is `DIRECT_URL`, else `DATABASE_URL` (an empty value counts as unset), resolved once and given to the engine as is (plus the TLS settings below). `SIGTERM` / `SIGINT` (a runner timeout) are passed on to the running `migrate deploy`, which stops on its own terms; the release exits with its code and never starts the seed after a signal.

The seed:
- refuses (exit 2, nothing written) unless `SEED_SYNTHETIC_OK=1`;
- needs `APP_CRED_KEY` (exit 1 without it, nothing written);
- skips (exit 0, one line "Synthetic seed skipped", nothing written) when the database holds any fund or any user it did not create (seeded funds have fixed ids, seeded users fixed `example.org` addresses). A fund or an account created by hand on staging therefore stops the seeding but not the deploys;
- is idempotent: a second run writes nothing, passwords included (a stored hash that already verifies is kept).
- removes passwords it set before: on a run with `SEED_STAFF_PASSWORD` (or `SEED_ADMIN_PASSWORD`) unset, the seeded staff (or the seeded admin) lose their credential account and their sessions, so an old password stops working. Only the seed's own `example.org` users are touched.

What the seed creates: three funds (`alpha.lacaisse.eu` and `beta.lacaisse.eu`, served at `alpha.<APP_DOMAIN>` and `beta.<APP_DOMAIN>`, and `caisse-gamma.example.org` as a custom domain value; alpha has member login on; beta's hosting subscription is left to accept, the others are waived), an OWNER and an OPERATOR per fund (`owner.alpha@example.org`, `operator.alpha@example.org`, and so on; password `SEED_STAFF_PASSWORD` when set), a platform admin (`platform-admin@example.org`, `User.globalRole` ADMIN; password `SEED_ADMIN_PASSWORD` when set, never the staff one), members with cards, spare cards, tiers and merchants. All names say "Synthetic" or "Test"; all addresses are under `example.org`. Each fund gets a fake Citizen Pay treasury id (so the crons pick it up in mock mode) and two encrypted cells (a fake API key and a freshly generated minter key that holds nothing), so a key rotation has something to re-encrypt.

### Database TLS

`DATABASE_CA_CERT` (the PEM of the CA that signed the database's certificate) turns on TLS with full verification for every connection: the app's Prisma client (`services/db/tls.ts`), the migration engine and the seed. The chain must lead to that CA and the certificate must name the host of the URL (a DNS name or an IP address SAN). The URL's own `sslmode` and related parameters are replaced. A PEM flattened to one line with literal `\n` is accepted. A malformed URL fails with an error that carries no part of it. Without `DATABASE_CA_CERT`, the app uses the URL as is, exactly as on Vercel.

Prisma's migration engine takes the CA as a file, so `release.mjs` writes it to a fresh private temporary directory (0700, file 0600), passes `sslmode=require&sslcert=<file>&sslaccept=strict` to the engine, and removes the directory when the migration ends. The engine on macOS cannot speak TLS 1.3; inside the image (Linux, OpenSSL 3) it can.

Without `sslaccept=strict`, Prisma's migration engine does not verify the server certificate at all, whatever `sslmode` says (`sslmode=verify-full` against a certificate from an unknown CA connects). So the release command never runs migrations over unverified TLS: with `DATABASE_CA_CERT` it verifies against that CA; without it, a URL whose `sslmode` is `require`, `verify-ca` or `verify-full` gets `sslaccept=strict` and is verified against the system roots (fails closed for a private CA). A URL without `sslmode`, or with `sslmode=disable`, is left alone (plain local Postgres).

### Behind the runner's edge

The app expects the edge to pass the original host: `Host` (and `X-Forwarded-Host`) = the name the browser asked for, and `X-Forwarded-Proto: https`. The connection from the edge is plain HTTP.

**Client address.** The in-memory per-IP attempt limiters (sign-up, member login, invite codes) key on `services/http/client-ip.ts`: the FIRST entry of `X-Forwarded-For`, else `X-Real-IP`, else one shared "unknown" bucket. The database limits on sign-in and account mails key on `services/auth/request-ip.ts`: the LAST entry of `X-Forwarded-For` (none = no per-address limit). The app trusts that header completely. So the edge must guarantee: every request reaching the app carries an `X-Forwarded-For` that the edge itself set to the address of the TCP peer it accepted, REPLACING (not appending to) any `X-Forwarded-For` the client sent. If the edge appended instead, a client could choose the first entry and dodge every limiter. Caddy does this by default as long as no `trusted_proxies` is configured; that also means no proxying CDN in front of the runner (every client would get the CDN's address). The container must not be reachable except through the edge (the runner publishes no port).

Host handling does not depend on the scheme the request arrived with. `proxy.ts` classifies the host against `APP_DOMAIN`; absolute URLs (auth host, fund URLs, redirects, emails, Better Auth's base URL and trusted origins, the passkey RP ID) are built from `APP_DOMAIN` and `https` whenever `NODE_ENV=production` (always in the image). Session cookies stay host-only. A two-level `APP_DOMAIN` works: `acme.staging.lacaisse.eu` is the fund stored as `acme.lacaisse.eu`, and `a.b.staging.lacaisse.eu` is no fund.

### Platform endpoints

Both exist only in the image (empty 404 without `DEPLOY_TARGET=container`). Both are guarded exactly like the cron routes: `Authorization: Bearer <CRON_SECRET>` (compared in constant time), 401 on a wrong or missing bearer, 503 when `CRON_SECRET` is unset.

**`GET /api/internal/hostname-allowed?hostname=<lowercase fqdn>`** (on-demand TLS). 200 for `APP_DOMAIN`, `auth.<APP_DOMAIN>`, `<sub>.<APP_DOMAIN>` of an existing fund, a registered custom `Fund.domain`, and `SIGNING_HOST` while it is set. 404 for anything else, including reserved subdomains (`www`, `api`, `admin`, `app`, `sign` when no signing host is set), deeper names, and `*.lacaisse.eu` names on a non-production apex. 400 on missing, repeated or malformed input (upper case, a port, a trailing dot). Empty bodies. One unique-index lookup on `Fund.domain`, never a listing.

**`POST /api/maintenance/reencrypt-app-cred`** (APP_CRED_KEY rotation, built on `scripts/lib/app-cred-rotation*.ts`, the same code as `scripts/rotate-app-cred-key.ts`). With `APP_CRED_KEY=<new>` and `APP_CRED_KEY_PREVIOUS=<old>` in the environment, each call re-encrypts at most 50 cells sealed under the previous key, in one transaction, and answers 200 `{"done": <bool>, "reencrypted": <int>, "remaining": <int>, "skippedSeals": <int>}`. Call it until `done` is true; a call after that is a no-op (`{"done":true,"reencrypted":0,"remaining":0,"skippedSeals":0}`). Other answers mean "not done, read the app's log": 409 when a cell opens with neither key (nothing is written) or changed during the write (rolled back, call again), 500 when a key is malformed. The Safe address seals (`FundSafe.addressSeal`) count as cells: each is re-sealed under the new key. A seal that matches neither key does not stop the run: it is left as it is, counted in `skippedSeals` and logged with its row id (the CLI lists the ids too), and the app keeps showing that Safe's address as differing.

**A seal neither key made.** For each row id: (1) compare the Safe's address independently of La Caisse, with the address noted when the Safe was created or the one an owner reads out from their own Safe{Wallet}, opened directly; if it differs, stop and treat it as an incident. (2) If it is the same, clear the seal: `UPDATE "FundSafe" SET "addressSeal" = NULL WHERE id = '<row id>';`. The Safe turns amber. (3) An owner of the Safe or a fund OWNER presses "I compared this address" on the Safe's page, which reads the chain and writes a new seal.

**When it may be called.** Once a cell is sealed under the new key, a bundle version that holds only the old key can no longer decrypt it. So call the endpoint only when the deployment running the dual-key bundle (`APP_CRED_KEY=<new>`, `APP_CRED_KEY_PREVIOUS=<old>`) is live and the previous one (blue) has drained, and only if no rollback to an old-key-only bundle is intended. From then on, the dual-key bundle version is the rollback floor: never roll back below it.

### Crons

The ten routes of `vercel.json`, with the same schedules (UTC). Each is a `GET` with `Authorization: Bearer <CRON_SECRET>`. In the image (`DEPLOY_TARGET=container`) the routes run for real and require the bearer; on Vercel nothing changed. They do not depend on `Host`; the runner's `Host: <first domain>` (the apex) is fine. `payment-reminders` sends its emails one after the other inside the request: give it a generous `timeout`.

```yaml
crons:
  - { name: auth-exchange-cleanup,       schedule: "0 3 * * *",    path: /api/cron/auth-exchange-cleanup,       bearer: CRON_SECRET }
  - { name: citizenpay-operation-status, schedule: "*/5 * * * *",  path: /api/cron/citizenpay-operation-status, bearer: CRON_SECRET }
  - { name: citizenpay-bank-sync,        schedule: "*/15 * * * *", path: /api/cron/citizenpay-bank-sync,        bearer: CRON_SECRET }
  - { name: citizenpay-period-close,     schedule: "*/30 * * * *", path: /api/cron/citizenpay-period-close,     bearer: CRON_SECRET }
  - { name: citizenpay-mint-retry,       schedule: "*/10 * * * *", path: /api/cron/citizenpay-mint-retry,       bearer: CRON_SECRET }
  - { name: annotation-resolve,          schedule: "*/2 * * * *",  path: /api/cron/annotation-resolve,          bearer: CRON_SECRET }
  - { name: payment-reminders,           schedule: "0 6 1 * *",    path: /api/cron/payment-reminders,           bearer: CRON_SECRET }
  - { name: topups,                      schedule: "* * * * *",    path: /api/cron/topups,                      bearer: CRON_SECRET }
  - { name: safe-sync,                   schedule: "*/2 * * * *",  path: /api/cron/safe-sync,                   bearer: CRON_SECRET }
  - { name: conversions,                 schedule: "*/2 * * * *",  path: /api/cron/conversions,               bearer: CRON_SECRET }
```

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

Set by the image (do not put them in a bundle): `NODE_ENV=production`, `HOSTNAME=0.0.0.0`, `PORT=3000`, `DEPLOY_TARGET=container`, `NEXT_TELEMETRY_DISABLED=1`.

"Secret" = goes in the lockbox bundle and nowhere else.

| Variable | Required | Secret | What |
|---|---|---|---|
| `DATABASE_URL` | yes | yes | Postgres URL for the app (and the release command when `DIRECT_URL` is unset) |
| `DIRECT_URL` | no | yes | Postgres URL for migrations only (Supabase's session pooler on Vercel); leave unset with a direct database |
| `DATABASE_CA_CERT` | no | no | PEM of the database's CA; turns on verified TLS (above) |
| `APP_DOMAIN` | yes | no | the apex, e.g. `staging.lacaisse.eu` |
| `BETTER_AUTH_SECRET` | yes | yes | signs sessions and encrypts the OAuth signing keys |
| `APP_CRED_KEY` | yes | yes | 64 hex chars; encrypts secrets stored in rows, signs unsubscribe links |
| `APP_CRED_KEY_PREVIOUS` | no | yes | only during a key rotation |
| `CRON_SECRET` | yes | yes | bearer of the crons and of the two platform endpoints |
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

**Staging leaves unset:** `CITIZENPAY_API_BASE_URL` (Citizen Pay mock mode), `RESEND_API_KEY` and `EMAIL_FROM` (email disabled), `CITIZENPAY_BUNDLER_URL`, `ALCHEMY_API_KEY`, `SAFE_RELAYER_PRIVATE_KEY`, `SAFE_API_KEY`, `WALLET_OAUTH_CLIENT_SECRET`, `CITIZENPAY_API_AUDIENCE`, `PLATFORM_BILLING_EMAIL`, `DIRECT_URL`. It sets `SEED_SYNTHETIC_OK=1` while it uses the seed argv.

## Signing host

Off until `SIGNING_HOST` is set. With it, Safe signing passkeys are registered and used only on that one host, which serves nothing but the signing pages, so that script on a fund host, the auth host or a custom domain cannot use a key registered there.

**Older keys.** A key registered before the switch (RP ID = the apex) keeps working, on the signing host. It has the protection of the signing host only once it has been replaced by a key for the signing host and the owner change has been executed on each Safe it owns; until then it stays bound to the apex, not to the signing host. The Safe page's Signers tab marks such owners "older key" while the host is on, so that everyone sees who still has to move.

- **Name.** A host directly below `APP_DOMAIN` (it must end in `.<APP_DOMAIN>`; `auth`, `www`, `api`, `admin` and `app` are refused): `sign.lacaisse.eu` in production, `sign.staging.lacaisse.eu` on staging. Lower case, no port, no scheme. A malformed value counts as unset. `sign` is reserved as a fund name, so no fund can own it.
- **DNS and certificate.** The name must resolve to the same edge as the apex and the fund hosts, with a certificate for exactly that name (a wildcard `*.<APP_DOMAIN>` covers it). With on-demand TLS, `GET /api/internal/hostname-allowed` answers 200 for it once the variable is set. The edge must pass the original `Host`, as for every other host.
- **What it serves** (`services/host/signing-paths.ts`): `/`, `/t/<transactionId>`, `/key/<fundId>`, `/auth/exchange`, `/auth/logout`, `GET /api/auth/get-session`, `GET /api/auth/passkey/generate-authenticate-options`, `POST /api/auth/passkey/verify-authentication` and Next's static assets. `/recover` is routed but has no page, so it is 404. Everything else is 404 there, the platform endpoints included: call `/api/health*`, `/api/internal/*` and `/api/maintenance/*` with another `Host`. Its own CSP (`default-src 'none'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Referrer-Policy: no-referrer`. It publishes no `/.well-known/webauthn`.
- **Login** is the normal hand-off: the auth host accepts the signing host as `return_to` and sends a one-time code to its `/auth/exchange`; the session and step-up proof there belong to that host only.
- **Never unset or change it once a signing key was registered with it.** New keys get the signing host as their WebAuthn RP ID (`FundPasskeySigner.rpId`); such a key works on that exact name only. Unset the variable or point it at another name and those keys can no longer sign anywhere in the app (they are refused with "signing_key_elsewhere"); their owners would have to replace them, which needs enough other owners' signatures to reach the threshold. If too few owners have a key outside the signing host, such as a hardware wallet, nobody can move the Safe's funds until the old name is back: keep such owners on every Safe with real funds. Older keys (RP ID = the apex) keep working on the signing host and, if it is unset again, on the fund hosts.

## Local run

```sh
docker build -t lacaisse-webapp .
docker network create lc
docker run -d --name lc-db --network lc -e POSTGRES_PASSWORD=<generated> -e POSTGRES_DB=lacaisse postgres:17
# env file outside the repository: DATABASE_URL, APP_DOMAIN=staging.lacaisse.eu,
# BETTER_AUTH_SECRET, APP_CRED_KEY, CRON_SECRET (fresh random values), SEED_SYNTHETIC_OK=1
docker run --rm --network lc --env-file <file> lacaisse-webapp node release/release.mjs --seed
docker run -d --name lc-web --network lc -p 127.0.0.1:3000:3000 --env-file <file> lacaisse-webapp
curl -H 'Host: alpha.staging.lacaisse.eu' -H 'X-Forwarded-Proto: https' http://127.0.0.1:3000/
```

The image always builds `https://` URLs without a port (`NODE_ENV=production`), so a browser on `localhost` follows redirects to hosts it cannot reach. Use `curl` with a `Host` header, or a local proxy that answers for those names.
