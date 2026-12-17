-- New email type for Safe activity notices (2026-12-16), in its own
-- migration: a value added by ALTER TYPE ... ADD VALUE cannot be used in the
-- transaction that adds it. Nothing writes it until the code that sends the
-- notices is deployed.

SET lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "EmailType" ADD VALUE 'SAFE_ALERT';
