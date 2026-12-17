-- Celo support for Safe accounts, part 1: the new enum values, alone.
-- Postgres cannot use a new enum value in the transaction that adds it.

-- Fail fast on a busy table instead of queueing every other query behind it.
SET lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "FundSafeStatus" ADD VALUE 'ACTIVATING';

-- AlterEnum
ALTER TYPE "FundSafeTxKind" ADD VALUE 'MATCH_OWNERS';
