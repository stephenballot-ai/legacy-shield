#!/bin/bash
# Count or remove accounts that nobody uses: our test accounts, bot sign-ups,
# sign-ups that were never verified or used, and agents that registered
# themselves and never came back.
#
#   remove-unused-accounts.sh count           show how many there are (default)
#   remove-unused-accounts.sh delete <total>  remove them, if there are not more than <total>
#   remove-unused-accounts.sh undo            put them back, works once
#
# Except for test accounts, only accounts older than 60 days are removed, and
# never one with a document, a contact, a payment, a verified address or any
# other sign of use after signing up. When in doubt it is kept. Two things do not
# count: failed sign-ins, because bots cause them, and only looking around while
# still signed in, because that leaves no trace. A session lasts 30 days.
# Prints numbers only, because the logs of our workflows are public.
#
# "delete" keeps a copy in the database, in the schema removed_accounts. Someone
# who gets their account back has to sign in again. The copy holds personal data,
# so drop it within 30 days: DROP SCHEMA removed_accounts CASCADE;
set -euo pipefail

usage() { echo "usage: $0 [count | delete <total> | undo]" >&2; exit 2; }
mode=${1:-count}
total=${2:-}
case "$mode" in
  count | undo) [ -z "$total" ] || usage ;;
  delete) [[ "$total" =~ ^[0-9]{1,7}$ ]] || usage ;;
  *) usage ;;
esac

run_psql() {
  if [ -n "${DATABASE_URL:-}" ]; then
    psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse "$@"
  else
    docker exec -i legacyshield-postgres-1 sh -c \
      'exec psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}" "$@"' \
      psql -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse "$@"
  fi
}

if [ "$mode" = undo ]; then
  # Skips anyone whose address or referral code is taken by now. Drops the copy, so
  # that running this again can't bring back an account that its owner deleted.
  run_psql <<'SQL'
BEGIN;
SET LOCAL client_min_messages = warning;
INSERT INTO "User" SELECT * FROM removed_accounts."User" ON CONFLICT DO NOTHING;
INSERT INTO "ManagedAgent" SELECT * FROM removed_accounts."ManagedAgent" a
  WHERE EXISTS (SELECT 1 FROM "User" u WHERE u."id" = a."userId") ON CONFLICT DO NOTHING;
INSERT INTO "AuditLog" SELECT * FROM removed_accounts."AuditLog" l
  WHERE EXISTS (SELECT 1 FROM "User" u WHERE u."id" = l."userId") ON CONFLICT DO NOTHING;
SELECT count(u."id") AS "accounts put back", count(*) - count(u."id") AS "skipped" FROM removed_accounts."User" r LEFT JOIN "User" u USING ("id");
DROP SCHEMA removed_accounts CASCADE;
COMMIT;
SQL
  exit
fi

[ "$mode" = delete ] && delete=true || delete=false
run_psql -v delete="$delete" -v total="${total:-0}" <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '10s';
-- Changes to accounts wait until this is done, normally well under a second
LOCK TABLE "User", "Session", "ManagedAgent", "File", "EmergencyContact" IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE account ON COMMIT DROP AS
SELECT
  u."id",
  u."createdAt",
  u."emailVerified",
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
  EXISTS (SELECT 1 FROM "Session" s WHERE s."userId" = u."id" AND s."expiresAt" > now()) AS signed_in,
  (
    u."tier" <> 'FREE' OR u."foundingMember" OR u."lifetimePurchase" OR u."lifetimePurchaseDate" IS NOT NULL
    OR u."stripeCustomerId" IS NOT NULL OR u."stripeSubscriptionId" IS NOT NULL OR u."subscriptionEndsAt" IS NOT NULL
    OR u."upgradeIntentCount" > 0 OR u."referralBonus" > 0
    OR u."twoFactorEnabled" OR u."twoFactorSecret" IS NOT NULL OR coalesce(cardinality(u."recoveryCodes"), 0) > 0
    OR u."emergencyKeyEncrypted" IS NOT NULL OR u."emergencyPhraseHash" IS NOT NULL OR u."emergencyLoginKeyHash" IS NOT NULL
    OR coalesce(u."lastLoginAt" > u."createdAt" + interval '1 day', false)
    OR u."updatedAt" > u."createdAt" + interval '1 day' -- changed something, or asked for a new link
    -- A link lasts a day. One that ends later was asked for after signing up.
    OR coalesce(u."emailVerificationExpires" > u."createdAt" + interval '1 day 1 minute', false)
    OR EXISTS (SELECT 1 FROM "File" f WHERE f."userId" = u."id") -- also deleted ones
    OR EXISTS (SELECT 1 FROM "EmergencyContact" c WHERE c."userId" = u."id")
    OR EXISTS (SELECT 1 FROM "User" r WHERE r."referredBy" = u."id" OR (u."referralCode" <> '' AND r."referredBy" = u."referralCode"))
    OR EXISTS (SELECT 1 FROM "ManagedAgent" a WHERE a."userId" = u."id"
      AND (a."lastIpAddress" IS NOT NULL OR a."lastUserAgent" IS NOT NULL OR a."onboardedAt" IS NOT NULL
        OR a."lastHeartbeatAt" > a."createdAt" + interval '1 minute' -- it has called us
        OR (a."status" <> 'SILENT' AND u."email" NOT LIKE 'agent-%@agent.legacyshield.internal'))) -- the owner made it
    OR EXISTS (SELECT 1 FROM "AuditLog" l WHERE l."userId" = u."id" AND l."action"::text <> 'LOGIN_FAILED'
      AND (l."action"::text NOT IN ('ACCOUNT_CREATED', 'LOGIN', 'LOGOUT') OR l."createdAt" > u."createdAt" + interval '1 day'))
  ) AS used,
  -- Only verifying or changing the address clears the link. Changing it also makes the
  -- account "not verified" again, and that was not in the audit log before 2026-12-28.
  u."emailVerificationToken" IS NULL AS no_open_link
FROM "User" u;

CREATE TEMP TABLE unused ON COMMIT DROP AS
SELECT "id", CASE
    WHEN is_test THEN '1 our own test accounts (e2e-...)'
    WHEN is_agent THEN '4 agents that registered themselves and never came back'
    WHEN is_bot THEN '2 throwaway or repeated Gmail addresses'
    ELSE '3 never verified, never used'
  END AS reason
FROM account
WHERE NOT used AND (is_test OR (
  "createdAt" < now() - interval '60 days' AND NOT signed_in
  AND (is_agent OR (NOT "emailVerified" AND NOT no_open_link))
));

\pset footer off
SELECT count(*) AS "all accounts", count(*) FILTER (WHERE is_agent) AS "agents that registered themselves",
  count(*) FILTER (WHERE NOT is_agent AND "emailVerified") AS "people, verified",
  count(*) FILTER (WHERE NOT is_agent AND NOT "emailVerified") AS "people, not verified",
  count(*) FILTER (WHERE used IS NULL) AS "unclear, kept" FROM account;
SELECT count(*) FILTER (WHERE used) AS "used", count(*) FILTER (WHERE NOT used AND no_open_link) AS "unused, but may have verified before",
  count(*) FILTER (WHERE NOT used AND NOT no_open_link AND "createdAt" >= now() - interval '60 days') AS "unused, but new"
  FROM account WHERE NOT is_agent AND NOT "emailVerified" AND NOT is_test;
SELECT reason AS "would be removed", count(*) FROM unused GROUP BY 1 UNION ALL SELECT 'total', count(*) FROM unused ORDER BY 1;

\if :delete
  CREATE TEMP TABLE before ON COMMIT DROP AS SELECT :total AS allowed,
    (SELECT count(*) FROM "User") AS users, (SELECT count(*) FROM "File") AS files, (SELECT count(*) FROM "EmergencyContact") AS contacts;

  DO $$ BEGIN
    IF (SELECT count(*) FROM unused) > (SELECT allowed FROM before) THEN
      RAISE EXCEPTION 'More accounts than the given total, nothing was removed';
    END IF;
    -- The first 10 accounts get Pro for free, see POST /auth/register
    IF (SELECT users FROM before) - (SELECT count(*) FROM unused) < 10 THEN
      RAISE EXCEPTION 'Fewer than 10 accounts would be left, and new ones would get Pro for free. Nothing was removed';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE contype = 'f' AND confrelid IN ('"User"'::regclass, '"ManagedAgent"'::regclass)
      AND conrelid NOT IN ('"File"'::regclass, '"EmergencyContact"'::regclass, '"Session"'::regclass, '"AuditLog"'::regclass, '"ManagedAgent"'::regclass))
    THEN RAISE EXCEPTION 'A table that this script does not know refers to accounts, nothing was removed'; END IF;
  END $$;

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
