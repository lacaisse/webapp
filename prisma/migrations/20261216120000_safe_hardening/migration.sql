-- Safe hardening, schema part (2026-12-16).
--   * FundPasskeySigner.rpId       — WebAuthn rpID of the signing credential
--                                    (null = APP_DOMAIN, every existing row);
--   * FundSafeOwner.holderUserId /  — who holds an EXTERNAL owner's key: a team
--     holderName                     member or a typed name (null = not recorded);
--   * Session.host                 — host the session was issued for (null =
--                                    legacy row, adopted on first use);
--   * AuthAttempt                  — attempt counter shared by all instances.
-- Additive only: nullable columns, one new table, one new foreign key on a
-- column that is null everywhere. Code deployed before this migration keeps
-- working: it neither reads nor writes these columns.
-- SAFE_ALERT is added to EmailType in the next migration, on its own.

SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "FundPasskeySigner" ADD COLUMN     "rpId" TEXT;

-- AlterTable
ALTER TABLE "FundSafeOwner" ADD COLUMN     "holderName" TEXT,
ADD COLUMN     "holderUserId" UUID;

-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "host" TEXT;

-- CreateTable
CREATE TABLE "AuthAttempt" (
    "key" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AuthAttempt_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "AuthAttempt_expiresAt_idx" ON "AuthAttempt"("expiresAt");

-- CreateIndex
CREATE INDEX "FundSafeOwner_holderUserId_idx" ON "FundSafeOwner"("holderUserId");

-- AddForeignKey
ALTER TABLE "FundSafeOwner" ADD CONSTRAINT "FundSafeOwner_holderUserId_fkey" FOREIGN KEY ("holderUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
