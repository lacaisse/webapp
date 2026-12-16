-- Celo support for Safe accounts, part 2. Only added columns and looser
-- uniqueness: existing rows cannot violate anything, and the previous release
-- keeps running against this schema.

-- Fail fast on a busy table instead of queueing every other query behind it.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Fund" ADD COLUMN     "celoEnabledAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "FundDisplayToken" ADD COLUMN     "chainId" INTEGER NOT NULL DEFAULT 100;

-- A registered token lives on its fund's token chain, which is not always 100.
UPDATE "FundDisplayToken" AS t
SET "chainId" = f."tokenChainId"
FROM "Fund" AS f
WHERE f."id" = t."fundId" AND t."chainId" <> f."tokenChainId";

-- AlterTable
ALTER TABLE "FundPasskeySigner" ADD COLUMN     "lostAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "FundSafe" ADD COLUMN     "activationBroadcasts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "foundingOwners" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "foundingThreshold" INTEGER,
ADD COLUMN     "primarySafeId" TEXT;

-- AlterTable
ALTER TABLE "FundSafeTransaction" ADD COLUMN     "pairId" TEXT;

-- The wider unique indexes exist before the old ones go.
-- CreateIndex
CREATE UNIQUE INDEX "FundDisplayToken_fundId_chainId_address_key" ON "FundDisplayToken"("fundId", "chainId", "address");

-- CreateIndex
CREATE UNIQUE INDEX "FundSafe_fundId_chainId_address_key" ON "FundSafe"("fundId", "chainId", "address");

-- CreateIndex
CREATE UNIQUE INDEX "FundSafe_primarySafeId_chainId_key" ON "FundSafe"("primarySafeId", "chainId");

-- CreateIndex
CREATE INDEX "FundSafeTransaction_pairId_idx" ON "FundSafeTransaction"("pairId");

-- DropIndex
DROP INDEX "FundDisplayToken_fundId_address_key";

-- DropIndex
DROP INDEX "FundSafe_fundId_address_key";

-- AddForeignKey
ALTER TABLE "FundSafe" ADD CONSTRAINT "FundSafe_primarySafeId_fkey" FOREIGN KEY ("primarySafeId") REFERENCES "FundSafe"("id") ON DELETE CASCADE ON UPDATE CASCADE;
