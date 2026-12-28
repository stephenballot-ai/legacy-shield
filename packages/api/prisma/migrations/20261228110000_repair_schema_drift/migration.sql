-- 20260215_fix_crypto_integrity is marked as applied in production, but its
-- changes are missing there (it needs gen_random_bytes, which is not installed).
-- Prisma fails to read any row with a NULL in these columns, so repair them.
-- Does nothing where that is already right.

-- An account without a salt and without documents has nothing to decrypt, so it
-- can start with a new salt. With documents we can't know which salt they used:
-- an empty one makes sign-in answer "contact support" instead of failing.
UPDATE "User" SET "keyDerivationSalt" =
  CASE WHEN EXISTS (SELECT 1 FROM "File" WHERE "File"."userId" = "User"."id")
    THEN ''
    ELSE md5("id" || random()::text) || md5("id" || clock_timestamp()::text || random()::text)
  END
WHERE "keyDerivationSalt" IS NULL;
ALTER TABLE "User" ALTER COLUMN "keyDerivationSalt" SET NOT NULL;

-- The owner can't open these documents: the IV of their key was never saved.
UPDATE "File" SET "ownerIV" = '__MISSING_IV__' WHERE "ownerIV" IS NULL;
ALTER TABLE "File" ALTER COLUMN "ownerIV" SET NOT NULL;

-- Production has these columns, but no migration ever added them.
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "emailVerificationToken" TEXT,
  ADD COLUMN IF NOT EXISTS "emailVerificationExpires" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "foundingMember" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "upgradeIntentCount" INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS "User_emailVerificationToken_key" ON "User"("emailVerificationToken");

UPDATE "User" SET "upgradeIntentCount" = 0 WHERE "upgradeIntentCount" IS NULL;
ALTER TABLE "User" ALTER COLUMN "upgradeIntentCount" SET NOT NULL;
