-- Sign in without sending the password or unlock phrase. See docs/account-keys.md.
-- Only adds columns, so the previous release still runs on this schema.
ALTER TABLE "User"
  ADD COLUMN "authVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "loginSalt" TEXT,
  ADD COLUMN "kdfIterations" INTEGER,
  ADD COLUMN "loginKeyHash" TEXT,
  ADD COLUMN "wrappedMasterKey" TEXT,
  ADD COLUMN "wrappedMasterKeyIv" TEXT,
  ADD COLUMN "emergencyKdfIterations" INTEGER,
  ADD COLUMN "emergencyLoginKeyHash" TEXT,
  ADD COLUMN "emergencyWrappedKey" TEXT,
  ADD COLUMN "emergencyWrappedKeyIv" TEXT,
  ALTER COLUMN "passwordHash" SET DEFAULT '',
  ALTER COLUMN "keyDerivationSalt" SET DEFAULT '';

-- A version 2 account must hold everything it needs to sign in and decrypt.
ALTER TABLE "User" ADD CONSTRAINT "User_authVersion_check" CHECK (
  "authVersion" = 1
  OR ("authVersion" = 2 AND num_nulls(
    "loginSalt", "kdfIterations", "loginKeyHash", "wrappedMasterKey", "wrappedMasterKeyIv") = 0)
);
ALTER TABLE "User" ADD CONSTRAINT "User_emergencyKeys_check" CHECK (
  num_nonnulls("emergencyKdfIterations", "emergencyLoginKeyHash", "emergencyWrappedKey", "emergencyWrappedKeyIv") = 0
  OR num_nulls("emergencyKdfIterations", "emergencyLoginKeyHash", "emergencyWrappedKey", "emergencyWrappedKeyIv",
    "emergencyKeyEncrypted", "emergencyKeySalt") = 0
);
