#!/bin/bash
# Count or remove accounts that nobody uses: test accounts, bot sign-ups, sign-ups
# that were never verified or used, and agents that registered themselves and
# never came back.
#
#   remove-unused-accounts.sh count    show how many there are (default)
#   remove-unused-accounts.sh delete   remove them, after saving a copy
#
# An account with a document, a contact, a payment, a verified address or any sign
# of use after its first day is never touched, whatever its address looks like.
# Prints numbers only, because deploy logs are public.
#
# The copy is in the database, in the schema removed_accounts. To undo a removal:
#   INSERT INTO "User" SELECT * FROM removed_accounts."User";
#   INSERT INTO "ManagedAgent" SELECT * FROM removed_accounts."ManagedAgent";
#   INSERT INTO "AuditLog" SELECT * FROM removed_accounts."AuditLog";
# It holds personal data, so drop it within 30 days:
#   DROP SCHEMA removed_accounts CASCADE;
set -euo pipefail

mode=${1:-count}
case "$mode" in count) delete=false ;; delete) delete=true ;; *) echo "usage: $0 [count|delete]" >&2; exit 2 ;; esac

run_psql() {
  if [ -n "${DATABASE_URL:-}" ]; then
    psql "$DATABASE_URL" "$@"
  else
    docker exec -i legacyshield-postgres-1 sh -c 'exec psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}" "$@"' psql "$@"
  fi
}

run_psql -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse -v delete="$delete" <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '10s';
-- Nobody can sign up, verify or upload halfway
LOCK TABLE "User", "ManagedAgent", "File", "EmergencyContact" IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE account ON COMMIT DROP AS
SELECT
  u."id",
  u."createdAt",
  u."email" LIKE 'agent-%@agent.legacyshield.internal' AS is_agent,
  u."email" ~ '^e2e-[0-9]{13}(-b)?@legacyshield\.eu$' AS is_test,
  split_part(lower(u."email"), '@', 2) IN (
    '10minutemail.com', 'a7gi.ru', 'a7goldinvest.ru', 'dropmail.me', 'fakeinbox.com', 'getnada.com',
    'guerrillamail.biz', 'guerrillamail.com', 'guerrillamail.info', 'guerrillamail.net', 'guerrillamail.org',
    'maildrop.cc', 'mailinator.com', 'mintemail.com', 'sharklasers.com', 'temp-mail.org', 'tempmail.com',
    'throwawaymail.com', 'trashmail.com', 'yopmail.com'
  ) OR (
    -- Gmail ignores dots: many accounts on one inbox
    lower(u."email") ~ '@(gmail|googlemail)\.com$' AND count(*) OVER (PARTITION BY
      replace(split_part(split_part(lower(u."email"), '@', 1), '+', 1), '.', ''),
      lower(u."email") ~ '@(gmail|googlemail)\.com$') > 1
  ) AS is_bot,
  u."emailVerified",
  (
    u."tier" <> 'FREE' OR u."foundingMember" OR u."lifetimePurchase" OR u."lifetimePurchaseDate" IS NOT NULL
    OR u."stripeCustomerId" IS NOT NULL OR u."stripeSubscriptionId" IS NOT NULL OR u."subscriptionEndsAt" IS NOT NULL
    OR u."upgradeIntentCount" > 0 OR u."referralBonus" > 0
    OR u."twoFactorEnabled" OR u."twoFactorSecret" IS NOT NULL OR coalesce(cardinality(u."recoveryCodes"), 0) > 0
    OR u."emergencyKeyEncrypted" IS NOT NULL OR u."emergencyPhraseHash" IS NOT NULL OR u."emergencyLoginKeyHash" IS NOT NULL
    OR coalesce(u."lastLoginAt" > u."createdAt" + interval '1 day', false)
    OR EXISTS (SELECT 1 FROM "File" f WHERE f."userId" = u."id") -- also deleted ones
    OR EXISTS (SELECT 1 FROM "EmergencyContact" c WHERE c."userId" = u."id")
    OR EXISTS (SELECT 1 FROM "User" r WHERE r."referredBy" = u."id" OR (u."referralCode" <> '' AND r."referredBy" = u."referralCode"))
    OR EXISTS (SELECT 1 FROM "ManagedAgent" a WHERE a."userId" = u."id"
      AND (a."lastIpAddress" IS NOT NULL OR a."lastUserAgent" IS NOT NULL OR a."onboardedAt" IS NOT NULL
        OR a."lastHeartbeatAt" > a."createdAt" + interval '1 minute' -- it has called us
        OR (a."status" <> 'SILENT' AND u."email" NOT LIKE 'agent-%@agent.legacyshield.internal'))) -- the owner made it
    OR EXISTS (SELECT 1 FROM "AuditLog" l WHERE l."userId" = u."id" AND (l."action"::text LIKE 'FILE%'
      OR l."action"::text LIKE 'EMERGENCY%' OR (l."createdAt" > u."createdAt" + interval '1 day' AND l."action"::text <> 'LOGIN_FAILED')))
  ) AS used
FROM "User" u;

CREATE TEMP TABLE unused ON COMMIT DROP AS
SELECT "id", CASE
    WHEN is_test THEN '1 our own test accounts (e2e-...)'
    WHEN is_bot THEN '2 throwaway or repeated Gmail addresses'
    WHEN is_agent THEN '4 agents that registered themselves and never came back'
    ELSE '3 never verified, never used, older than 30 days'
  END AS reason
FROM account
WHERE NOT used AND CASE
    WHEN is_test THEN true
    WHEN is_agent THEN "createdAt" < now() - interval '30 days'
    WHEN is_bot THEN NOT "emailVerified" AND "createdAt" < now() - interval '7 days'
    ELSE NOT "emailVerified" AND "createdAt" < now() - interval '30 days'
  END;

\pset footer off
SELECT count(*) AS "all accounts", count(*) FILTER (WHERE is_agent) AS "agents that registered themselves",
  count(*) FILTER (WHERE NOT is_agent AND "emailVerified") AS "people, verified",
  count(*) FILTER (WHERE NOT is_agent AND NOT "emailVerified" AND used) AS "people, not verified but used",
  count(*) FILTER (WHERE NOT is_agent AND NOT "emailVerified" AND NOT used) AS "people, not verified, not used",
  count(*) FILTER (WHERE used IS NULL) AS "unclear, kept" FROM account;
SELECT reason AS "would be removed", count(*) FROM unused GROUP BY 1 UNION ALL SELECT 'total', count(*) FROM unused ORDER BY 1;

\if :delete
  CREATE TEMP TABLE before ON COMMIT DROP AS SELECT
    (SELECT count(*) FROM "User") AS users, (SELECT count(*) FROM "File") AS files, (SELECT count(*) FROM "EmergencyContact") AS contacts;

  -- Fails if an earlier copy is still there, so that it can't be overwritten
  CREATE SCHEMA removed_accounts;
  CREATE TABLE removed_accounts."User" AS SELECT * FROM "User" WHERE "id" IN (SELECT "id" FROM unused);
  CREATE TABLE removed_accounts."ManagedAgent" AS SELECT * FROM "ManagedAgent" WHERE "userId" IN (SELECT "id" FROM unused);
  CREATE TABLE removed_accounts."AuditLog" AS SELECT * FROM "AuditLog" WHERE "userId" IN (SELECT "id" FROM unused);

  DELETE FROM "AuditLog" WHERE "userId" IN (SELECT "id" FROM unused);
  DELETE FROM "User" WHERE "id" IN (SELECT "id" FROM unused);

  DO $$ BEGIN
    IF (SELECT files FROM before) <> (SELECT count(*) FROM "File")
      OR (SELECT contacts FROM before) <> (SELECT count(*) FROM "EmergencyContact")
      OR (SELECT users FROM before) <> (SELECT count(*) FROM "User") + (SELECT count(*) FROM removed_accounts."User")
    THEN RAISE EXCEPTION 'The numbers do not add up, nothing was removed'; END IF;
  END $$;
  COMMIT;
  SELECT count(*) AS "accounts left" FROM "User";
\else
  ROLLBACK;
  \echo Nothing was changed.
\endif
SQL
