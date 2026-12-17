-- The setup a Safe was created with (owners in deployment order, threshold),
-- so its address can be recomputed offline from salt, setup and the pinned
-- proxy code (services/safe/safe-address.ts), and a seal over the Safe's
-- identity, address and setup, keyed from the server's environment
-- (services/safe/address-seal.ts). Additive: Safes created before keep an
-- empty record and no seal until an owner confirms the address.
SET lock_timeout = '5s';

ALTER TABLE "FundSafe" ADD COLUMN "setupOwners" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "FundSafe" ADD COLUMN "setupThreshold" INTEGER;
ALTER TABLE "FundSafe" ADD COLUMN "addressSeal" TEXT;
