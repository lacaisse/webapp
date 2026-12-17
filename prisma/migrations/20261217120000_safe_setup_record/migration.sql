-- The setup a Safe was created with (owners in deployment order, threshold),
-- so its address can be recomputed offline from salt, setup and the pinned
-- proxy code (services/safe/safe-address.ts). Additive: Safes created before
-- keep an empty record until sync finds their setup from the owner rows.
SET lock_timeout = '5s';

ALTER TABLE "FundSafe" ADD COLUMN "setupOwners" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "FundSafe" ADD COLUMN "setupThreshold" INTEGER;
