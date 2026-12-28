/**
 * Account keys: what the server stores and checks so that it never needs a
 * password or unlock phrase. See docs/account-keys.md.
 */
import crypto from 'crypto';
import type { User } from '@prisma/client';
import { z } from 'zod';
import { normalizeEmail } from '../lib/emailHygiene';
import { prisma } from '../lib/prisma';
import { hashPassword, verifyPassword } from './auth';

const MIN_KDF_ITERATIONS = 600_000;
const MAX_KDF_ITERATIONS = 5_000_000;
/** bcrypt ignores everything after this many bytes. */
const BCRYPT_MAX_BYTES = 72;
/** Hash of a discarded random value. Checking against it when there is no account
 * takes as long as a wrong password. */
const DUMMY_HASH = '$2b$10$q6DkuoAzZpwN3rnauv2MVOSDvSg2i578C7bTRDbfZYXTW3WN/2gYy';

const hexKey = z.string().regex(/^[0-9a-f]{64}$/);

/** What the browser makes from a password or unlock phrase, and the key it protects with it. */
export const protectedKeySchema = z.object({
  loginSalt: hexKey,
  kdfIterations: z.number().int().min(MIN_KDF_ITERATIONS).max(MAX_KDF_ITERATIONS),
  loginKey: hexKey,
  wrappedKey: z.string().regex(/^[A-Za-z0-9+/]{64}$/), // 32-byte key + 16-byte GCM tag
  wrappedKeyIv: z.string().regex(/^[A-Za-z0-9+/]{16}$/), // 12 bytes
});
export type ProtectedKey = z.infer<typeof protectedKeySchema>;

/** Proof that the owner is present: a login key, or the password for a version 1 account. */
export const ownerSecretSchema = z.object({
  loginKey: hexKey.optional(),
  password: z.string().min(1).optional(),
  /** The browser's master key opened everything, so the end of a very long password is right. */
  keyConfirmed: z.boolean().optional(),
});
export type OwnerSecret = z.infer<typeof ownerSecretSchema>;

/** For pages loaded before version 2, which send a password or unlock phrase we no longer want. */
export const PAGE_OUT_OF_DATE = {
  error: {
    code: 'PAGE_OUT_OF_DATE',
    message: 'LegacyShield was just updated. Reload this page and try again. If that does not help, wait a few minutes.',
  },
} as const;

/**
 * Find an account by the email someone typed. Some older accounts were stored
 * without normalising the email, so fall back to the address as typed.
 */
export async function findUserByEmail(typed: string): Promise<User | null> {
  return (
    (await prisma.user.findUnique({ where: { email: normalizeEmail(typed) } })) ??
    (await prisma.user.findFirst({
      // Prisma compares with ILIKE here, so _ and % must be escaped
      where: { email: { equals: typed.trim().replace(/[\\_%]/g, '\\$&'), mode: 'insensitive' } },
      orderBy: { createdAt: 'asc' },
    }))
  );
}

/**
 * What the browser needs to derive a login key. Without a known salt, make up a
 * stable one, so an unknown email looks like any version 2 account.
 */
export function preloginAnswer(
  kind: 'account' | 'emergency',
  email: string,
  salt?: string | null,
  kdfIterations?: number | null
) {
  return {
    authVersion: 2,
    loginSalt:
      salt ??
      crypto
        .createHmac('sha256', process.env.JWT_SECRET as string)
        .update(`prelogin:${kind}:${normalizeEmail(email)}`)
        .digest('hex'),
    kdfIterations: kdfIterations ?? MIN_KDF_ITERATIONS,
  };
}

/** Compare a secret with a hash. Takes as long when there is nothing to compare with. */
export async function verifySecret(secret: string, hash: string | null | undefined): Promise<boolean> {
  const matches = await verifyPassword(secret, hash || DUMMY_HASH);
  return matches && !!hash;
}

/** Each account version accepts only its own kind of secret. */
export async function verifyOwner(user: User, { loginKey, password }: OwnerSecret): Promise<boolean> {
  return user.authVersion === 2
    ? verifySecret(loginKey ?? '', loginKey && user.loginKeyHash)
    : verifySecret(password ?? '', password && user.passwordHash);
}

/**
 * bcrypt can't tell whether the end of a very long password was mistyped. Saving
 * keys made from a mistyped one would lock the owner out of their documents.
 */
export const needsKeyConfirmation = ({ password, keyConfirmed }: OwnerSecret) =>
  !!password && Buffer.byteLength(password) >= BCRYPT_MAX_BYTES && !keyConfirmed;

/** The columns for a version 2 account. */
export async function accountKeyColumns(keys: ProtectedKey) {
  return {
    authVersion: 2,
    loginSalt: keys.loginSalt,
    kdfIterations: keys.kdfIterations,
    loginKeyHash: await hashPassword(keys.loginKey),
    wrappedMasterKey: keys.wrappedKey,
    wrappedMasterKeyIv: keys.wrappedKeyIv,
  };
}

/** Which way emergency access was set up. Null if it was not. */
export function emergencyVersion(
  user: Pick<User, 'emergencyKeyEncrypted' | 'emergencyPhraseHash' | 'emergencyLoginKeyHash'>
): 1 | 2 | null {
  if (!user.emergencyKeyEncrypted) return null;
  if (user.emergencyPhraseHash) return 1;
  return user.emergencyLoginKeyHash ? 2 : null;
}

/** What the owner's browser needs to open the vault. Only for owner sessions. */
export function unlockData(user: User) {
  const { emergencyKeyEncrypted } = user;
  if (user.authVersion !== 2) {
    return { authVersion: 1, salt: user.keyDerivationSalt, emergencyKeyEncrypted };
  }
  return {
    authVersion: 2,
    loginSalt: user.loginSalt,
    kdfIterations: user.kdfIterations,
    wrappedKey: user.wrappedMasterKey,
    wrappedKeyIv: user.wrappedMasterKeyIv,
    emergencyKeyEncrypted,
  };
}
