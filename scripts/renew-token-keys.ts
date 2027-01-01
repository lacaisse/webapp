// SPDX-License-Identifier: AGPL-3.0-or-later
// Renew the token signing keys after BETTER_AUTH_SECRET changed, e.g. when the
// database moved to a host with its own secret. Run it after the import and
// before the app receives its first request.
//
//   DATABASE_URL='<url>' npx tsx scripts/renew-token-keys.ts            # dry run
//   DATABASE_URL='<url>' npx tsx scripts/renew-token-keys.ts --apply    # writes
//
// `--apply` sets expiresAt = now() on the live `Jwks` rows; Better Auth then
// creates a new key at the next signing. Running it again changes nothing
// until a new key exists. Prints counts only.

import "dotenv/config";

import { PrismaPg } from "@prisma/adapter-pg";

import { PrismaClient } from "../services/db/generated/client";
import { pgTlsConfig } from "../services/db/tls";

import { expireLiveTokenKeys, tokenKeysStatus } from "./lib/token-keys";

const APPLY = process.argv.includes("--apply");

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}

const prisma = new PrismaClient({
  adapter: new PrismaPg(pgTlsConfig(DATABASE_URL, process.env.DATABASE_CA_CERT)),
});

async function main() {
  const { liveKeys, pinnedResources } = await tokenKeysStatus(prisma);
  console.log(`${APPLY ? "APPLY" : "DRY RUN"} — token signing keys`);
  console.log(`${liveKeys} live key(s) in Jwks`);
  console.log(`${pinnedResources} OauthResource row(s) with a signingKeyId`);
  if (pinnedResources > 0) {
    console.log("This count must be 0: a resource with a key of its own is not renewed by this command.");
  }
  if (!APPLY) {
    console.log("Re-run with --apply to expire the live keys.");
    return;
  }
  console.log(`${await expireLiveTokenKeys(prisma)} key(s) expired.`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
