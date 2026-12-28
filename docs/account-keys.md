# Account keys: signing in without sending the password

## Goal

The server can check who you are without receiving your password, your unlock phrase, or any key that opens a document.

Until December 2026 the browser sent both. The server also held the salts, so a compromised server could have derived the keys.

## Keys

| Key | Made from | Where it goes |
|---|---|---|
| Stretched key | PBKDF2-SHA256(password, login salt, 600,000 rounds) | Stays in the browser |
| Login key | HKDF-SHA256(stretched key, `legacyshield/account/login-key/v2`) | Sent at sign-in. The server stores its bcrypt hash |
| Wrapping key | HKDF-SHA256(stretched key, `legacyshield/account/wrapping-key/v2`) | Stays in the browser |
| Master key | Random 256 bits. Older accounts keep the one they had | Stored on the server, encrypted with the wrapping key |
| Emergency key | Random 256 bits | Stored on the server twice: encrypted with the master key, and with the wrapping key of the unlock phrase |
| File keys | Random 256 bits per file | Stored on the server, encrypted with the master key and with the emergency key |

HKDF is one-way, so the login key does not reveal the stretched key or the wrapping key. All encryption is AES-256-GCM.

The password is normalised with Unicode NFKC first, so it works from any keyboard. The unlock phrase works the same way as the password, with `emergency` instead of `account` in the HKDF labels. Extra spaces in it don't matter, because contacts often type it from paper.

The code is in `packages/web/src/lib/crypto/protectedKey.ts` (keys) and `packages/web/src/lib/account.ts` (sign-in, unlock, password change).

## Flows

**Sign in.** `POST /auth/prelogin` returns the login salt and round count. The browser derives both keys and sends the login key to `POST /auth/login`. It gets back a session and the encrypted master key. With 2FA, the encrypted master key comes only after the code. Unknown emails get a stable made-up salt, so they look like version 2 accounts.

**Unlock after a page reload.** Keys live in memory only. `GET /auth/keys` returns the encrypted master key, and decryption fails if the password is wrong.

**Change password.** The master key stays the same and is encrypted again under the new password. No document changes. Other devices are signed out.

**Set up emergency access.** The browser makes a new emergency key and encrypts every file key with it. The server saves the emergency key and all file keys in one transaction, and refuses the request if any document is missing from it. If the owner's copy of a file key is broken, the browser uses the contacts' copy and repairs the owner's. Documents without any working copy are named, and left out only if the owner agrees.

**Open a vault as emergency contact.** The same as signing in, with the unlock phrase.

**Upload.** The browser says which emergency key it used for the document. If emergency access changed in the meantime, the server refuses the upload, because contacts could not open that document. Uploads and emergency setups of one account wait for each other.

**Refresh.** All tabs of a browser share one refresh cookie. A tab signs out if the cookie turns out to be someone else's, so that two people's keys and vaults never mix.

Agents have an API key, not a password. They cannot reach any endpoint that reads or changes account keys, 2FA, recovery codes, emergency access or emergency contacts.

## Migration

### Accounts

Accounts have an `authVersion`. Existing accounts are version 1 and new ones are version 2.

An account moves to version 2 the next time its owner signs in or unlocks the vault. Version 1 derives the master key from the password, so the browser knows it at that moment. It encrypts that key under a new wrapping key, checks that it can decrypt the result, and sends it to `POST /auth/upgrade` together with the password. The server checks the password and changes the account in one update. This is the last time the password is sent.

The master key stays the same, so no file is re-encrypted.

bcrypt ignores everything after 72 bytes, so for longer passwords the server cannot tell if the end was mistyped. The browser upgrades those accounts only if its master key opens every document and the emergency key. Otherwise they stay on version 1. If nothing opens, the browser refuses to sign in and points to support, because documents uploaded with a wrong key would be lost.

### Emergency access

The browser cannot upgrade an unlock phrase, because it does not know it. Owners see a notice asking them to set a phrase again. They can use the same one. Until then the old phrase keeps working for their contacts, and is sent to the server when used.

The version 1 values are deleted at that moment. If `emergencyPhraseHash` is set, emergency access is version 1, whatever the other columns hold.

## Rolling back

The migration only adds columns, so the previous release runs on the new schema. To roll back, revert the commit and deploy. Then:

- Upgraded accounts keep their old password hash and salt for now, so they can sign in to the previous release and open their files.
- Accounts created after the change, and accounts that changed their password after it, cannot sign in to the previous release.
- Unlock phrases set after the change do not work in the previous release.

The previous release can change passwords without updating the version 2 columns. So before rolling forward again, put those accounts back on version 1:

```sql
UPDATE "User" SET "authVersion" = 1
WHERE "authVersion" = 2 AND "id" IN (
  SELECT "userId" FROM "AuditLog"
  WHERE "action" = 'PASSWORD_CHANGE' AND "createdAt" > '<time of the rollback>'
);
```

### If a migration fails

Deploys migrate before the new version starts. If a migration fails, Postgres undoes it and the previous version keeps running, but Prisma refuses every later deploy, including those with only blog posts. After fixing the cause, mark it as handled on the server:

```bash
cd /opt/legacyshield && docker compose --env-file .env.prod -f docker-compose.prod.yml -f app/infrastructure/legacy-minio.compose.yml \
  run --rm --no-deps api npx prisma migrate resolve --rolled-back <migration name>
```

## Support: "does not open any of your documents"

Someone with a password of 72 bytes or more gets this message when no document opens with it. Usually the end is mistyped. If they are sure it is right, their only documents are ones that no password opens: uploaded after a typo in the old unlock prompt, or stored by an agent with its own key. Check who is asking first. Then mark those documents as deleted, and the owner can sign in again:

```sql
UPDATE "File" SET "deletedAt" = now() WHERE "id" IN ('<document id>') AND "deletedAt" IS NULL;
```

## Cleanup

Once a rollback is no longer needed, delete the old values of upgraded accounts:

```sql
UPDATE "User" SET "passwordHash" = '', "keyDerivationSalt" = '' WHERE "authVersion" = 2;
```

This matters for security. Until then, someone with a copy of the database can test password guesses for upgraded accounts at the old cost of 100,000 rounds. New accounts are not affected.

Later, remove the version 1 paths. That also closes the downgrade described under Limits. Three groups need a decision first, because only the owner can move them: accounts that have not signed in, accounts with a very long password that could not be confirmed, and unlock phrases that were not set again.

## Limits

- **Weak passwords and phrases.** Someone with the database can test guesses offline. 600,000 rounds makes each guess slower, but does not save a weak one. The rules for passwords and phrases are checked in the browser only, because the server never sees them.
- **The web app itself.** A compromised server could serve code that steals passwords. Any web app has this limit. The same goes for scripts from others: the Meta pixel in `MetaPixel.tsx` is off unless `NEXT_PUBLIC_META_PIXEL_ID` is set. If it is turned on, it also runs on the pages where people type their password.
- **Downgrade.** While version 1 exists, a compromised API could claim an account is still version 1 and be sent its password.
- **Older accounts and phrases.** Their keys were derived from a secret the server had received. Upgrading protects against a compromise from now on, not against one in the past. Setting a phrase again does replace the emergency key.
- **Changing the password does not change the master key.** Someone who had already unlocked the vault and kept the key would still have it.
- **Metadata.** File names, types, sizes, categories, tags, dates and emergency contacts are not encrypted.
- **Lost passwords.** The master key cannot be recovered without the password. A recovery code replaces the 2FA code and the password for signing in, but does not open documents.
