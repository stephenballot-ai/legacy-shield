/**
 * Signing in, unlocking and changing the password without sending it.
 * Version 1 accounts are upgraded on the way. See docs/account-keys.md.
 */
import { authApi, type OwnerSecret, type SessionResponse, type UnlockData } from './api/auth';
import { ApiError, setAccessToken, setExpectedUser } from './api/client';
import { filesApi } from './api/files';
import { deleteAccount as deleteAccountRequest } from './api/users';
import { canOpenFileKey } from './crypto/fileEncryption';
import {
  deriveLegacyKey,
  deriveSecretKeys,
  importAesKey,
  protectKey,
  randomKey,
  unwrapKey,
  wrapKey,
} from './crypto/protectedKey';

/** The keys of an unlocked vault. In memory only. */
export interface VaultKeys {
  masterKey: CryptoKey;
  /** Null if emergency access is not set up, or its key could not be opened */
  emergencyKey: CryptoKey | null;
  /** What the server stored for the emergency key when we read it. Sent along with uploads */
  emergencyKeyRef: string | null;
}

export interface SignedIn {
  session: SessionResponse;
  keys: VaultKeys;
}

export class WrongPasswordError extends Error {
  constructor(message = 'Incorrect password') {
    super(message);
    this.name = 'WrongPasswordError';
  }
}

/** Only for passwords the server can't check completely. The rest of the password matched. */
export class NothingOpensError extends Error {
  constructor() {
    super(
      'This password does not open any of your documents. Check it carefully, especially the end. ' +
        'If you are sure it is right, contact support@legacyshield.eu.'
    );
    this.name = 'NothingOpensError';
  }
}

type RawKey = Uint8Array<ArrayBuffer>;

const isApiError = (err: unknown, code: string) => err instanceof ApiError && err.code === code;

// ============================================================================
// EMERGENCY KEY, ENCRYPTED WITH THE MASTER KEY
// ============================================================================

export async function sealEmergencyKey(emergencyKey: RawKey, masterKey: CryptoKey): Promise<string> {
  const { wrappedKey, wrappedKeyIv } = await wrapKey(emergencyKey, masterKey);
  return `${wrappedKey}:${wrappedKeyIv}`;
}

async function openEmergencyKey(sealed: string | null, masterKey: CryptoKey): Promise<CryptoKey | null> {
  if (!sealed) return null;
  try {
    const [wrappedKey, wrappedKeyIv] = sealed.split(':');
    return await importAesKey(await unwrapKey({ wrappedKey, wrappedKeyIv }, masterKey));
  } catch {
    // The vault still works. The emergency access page asks to set it up again.
    console.warn('Could not open the emergency key');
    return null;
  }
}

// ============================================================================
// OPENING THE VAULT
// ============================================================================

async function toVaultKeys(masterKey: RawKey, emergencyKeyRef: string | null): Promise<VaultKeys> {
  const key = await importAesKey(masterKey);
  return { masterKey: key, emergencyKey: await openEmergencyKey(emergencyKeyRef, key), emergencyKeyRef };
}

/** bcrypt, which checks version 1 passwords, ignores everything after 72 bytes. */
const isTooLongToCheck = (password: string) => new TextEncoder().encode(password).length >= 72;

/** Stands for an IV that was never saved. No key opens such a document, so it proves nothing. */
const MISSING_IV = '__MISSING_IV__';

/** How much of the vault a version 1 master key opens. */
async function tryLegacyKey(raw: RawKey, emergencyKeyEncrypted: string | null) {
  const masterKey = await importAesKey(raw);
  const { files } = await filesApi.listFileKeys();
  const opened = await Promise.all(
    files
      .filter((file) => file.ownerIV !== MISSING_IV)
      .map((file) => canOpenFileKey(file.ownerEncryptedKey, file.ownerIV, masterKey))
  );
  if (emergencyKeyEncrypted) opened.push((await openEmergencyKey(emergencyKeyEncrypted, masterKey)) !== null);
  return { all: opened.every(Boolean), some: opened.some(Boolean), empty: opened.length === 0 };
}

/**
 * Open a version 1 vault and upgrade the account. The password is sent once more
 * for that, because the server has nothing else to check it against.
 */
async function openLegacyVault(
  password: string,
  data: Extract<UnlockData, { authVersion: 1 }>,
  passwordChecked: boolean
): Promise<VaultKeys> {
  const raw = await deriveLegacyKey(password, data.salt);
  const keys = await toVaultKeys(raw, data.emergencyKeyEncrypted);

  // The server can't tell if the end of a very long password was mistyped, but our key
  // can. Every document must open: a single one may have been uploaded after the same typo.
  const opens = isTooLongToCheck(password) ? await tryLegacyKey(raw, data.emergencyKeyEncrypted) : null;
  const keyConfirmed = opens?.all && !opens.empty ? true : undefined;

  try {
    await authApi.upgrade({ password, keyConfirmed, keys: await protectKey('account', password, raw) });
  } catch (err) {
    if (isApiError(err, 'INVALID_CREDENTIALS')) throw new WrongPasswordError();
    // Another tab or device was faster: use its keys.
    if (isApiError(err, 'ALREADY_UPGRADED')) return openVault(password, await authApi.getKeys());
    const notConfirmed = isApiError(err, 'KEY_NOT_CONFIRMED');
    if (!notConfirmed && !passwordChecked) throw err;
    if (opens && !opens.empty && !opens.some) throw new NothingOpensError();
    if (notConfirmed) return keys; // Stays on version 1
    // Signing in still works the old way. Try again next time.
    console.error('Account upgrade failed', err);
  }
  return keys;
}

async function openVault(
  password: string,
  data: UnlockData,
  { wrappingKey, passwordChecked = false }: { wrappingKey?: CryptoKey; passwordChecked?: boolean } = {}
): Promise<VaultKeys> {
  if (data.authVersion === 1) return openLegacyVault(password, data, passwordChecked);
  const key = wrappingKey ?? (await deriveSecretKeys('account', password, data)).wrappingKey;
  let raw: RawKey;
  try {
    raw = await unwrapKey(data, key);
  } catch {
    throw new WrongPasswordError();
  }
  return toVaultKeys(raw, data.emergencyKeyEncrypted);
}

/** Unlock the vault of a session that lost its keys, for example after a reload. */
export const unlock = async (password: string) => openVault(password, await authApi.getKeys());

// ============================================================================
// SIGN IN AND REGISTER
// ============================================================================

/** Returns the signed-in vault, or a function that finishes with a 2FA code. */
export async function signIn(
  email: string,
  password: string
): Promise<SignedIn | { withCode: (code: string) => Promise<SignedIn> }> {
  const prelogin = await authApi.prelogin(email);
  const derived = prelogin.authVersion === 2 ? await deriveSecretKeys('account', password, prelogin) : null;

  const finish = async (session: SessionResponse): Promise<SignedIn> => {
    try {
      setAccessToken(session.accessToken);
      setExpectedUser(session.user.id);
      return {
        session,
        keys: await openVault(password, session, { wrappingKey: derived?.wrappingKey, passwordChecked: true }),
      };
    } catch (err) {
      await authApi.logout().catch(() => {});
      setAccessToken(null);
      setExpectedUser(null);
      throw err;
    }
  };

  const res = await authApi.login(email, derived ? { loginKey: derived.loginKey } : { password });
  if ('requiresTwoFactor' in res) {
    return { withCode: async (code) => finish(await authApi.verifyTwoFactor(code, res.tempToken)) };
  }
  return finish(res);
}

/** Create an account with a random master key, and sign in to it. */
export async function register(email: string, password: string, referralCode?: string): Promise<SignedIn> {
  const masterKey = randomKey();
  const keys = await protectKey('account', password, masterKey);
  await authApi.register(email, keys, referralCode);

  const session = await authApi.login(email, { loginKey: keys.loginKey });
  if ('requiresTwoFactor' in session) throw new Error('Unexpected login response');
  setAccessToken(session.accessToken);
  setExpectedUser(session.user.id);
  return { session, keys: await toVaultKeys(masterKey, null) };
}

// ============================================================================
// CHANGES THAT NEED THE PASSWORD
// ============================================================================

/** Prove to the server that the owner typed the right password, and open the master key with it. */
async function proveOwner(password: string): Promise<{ secret: OwnerSecret; masterKey: RawKey }> {
  const data = await authApi.getKeys();
  if (data.authVersion === 2) {
    const { loginKey, wrappingKey } = await deriveSecretKeys('account', password, data);
    try {
      return { secret: { loginKey }, masterKey: await unwrapKey(data, wrappingKey) };
    } catch {
      throw new WrongPasswordError();
    }
  }

  const masterKey = await deriveLegacyKey(password, data.salt);
  if (!isTooLongToCheck(password)) return { secret: { password }, masterKey };
  if (!(await tryLegacyKey(masterKey, data.emergencyKeyEncrypted)).all) {
    throw new WrongPasswordError('This password does not open all your documents. Check it and try again.');
  }
  return { secret: { password, keyConfirmed: true }, masterKey };
}

/** The master key stays the same, so no document changes. */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const { secret, masterKey } = await proveOwner(currentPassword);
  await authApi.changePassword({ ...secret, keys: await protectKey('account', newPassword, masterKey) });
}

export async function deleteAccount(password: string, confirmation: string): Promise<void> {
  const data = await authApi.getKeys();
  const secret: OwnerSecret =
    data.authVersion === 2
      ? { loginKey: (await deriveSecretKeys('account', password, data)).loginKey }
      : { password };
  await deleteAccountRequest(secret, confirmation);
}

/** Check whether a key encrypted by one side opens with the other: are these the same key? */
export async function isSameKey(a: CryptoKey, b: CryptoKey): Promise<boolean> {
  try {
    await unwrapKey(await wrapKey(randomKey(), a), b);
    return true;
  } catch {
    return false;
  }
}
