/**
 * Emergency access: setting an unlock phrase, and opening a vault with one.
 * The phrase itself is never sent. See docs/account-keys.md.
 */
import { isSameKey, sealEmergencyKey, type VaultKeys } from './account';
import { emergencyAccessApi, type EmergencyAccessStatus } from './api/emergencyAccess';
import { setAccessToken } from './api/client';
import { filesApi } from './api/files';
import { reencryptFileKey } from './crypto/fileEncryption';
import {
  deriveLegacyKey,
  deriveSecretKeys,
  importAesKey,
  protectKey,
  randomKey,
  unwrapKey,
} from './crypto/protectedKey';

export const MIN_PHRASE_LENGTH = 12;

export interface EmergencySetup {
  keys: Pick<VaultKeys, 'emergencyKey' | 'emergencyKeyRef'>;
  /** Names of documents that don't open with the owner's own key, so contacts can't open them either */
  skipped: string[];
}

/**
 * Make a new emergency key, and give contacts access to every document with it.
 * The server saves all of it at once, so there is never a half-finished setup.
 */
export async function setUpEmergencyAccess(phrase: string, masterKey: CryptoKey): Promise<EmergencySetup> {
  const raw = randomKey();
  const emergencyKey = await importAesKey(raw);
  const [keys, emergencyKeyEncrypted, { files }] = await Promise.all([
    protectKey('emergency', phrase, raw),
    sealEmergencyKey(raw, masterKey),
    filesApi.listFileKeys(),
  ]);

  const fileKeys = [];
  const skipped = [];
  for (const file of files) {
    try {
      const { encryptedKey, iv } = await reencryptFileKey(
        file.ownerEncryptedKey,
        file.ownerIV,
        masterKey,
        emergencyKey
      );
      fileKeys.push({ fileId: file.id, emergencyEncryptedKey: encryptedKey, emergencyIV: iv });
    } catch {
      skipped.push(file);
    }
  }

  await emergencyAccessApi.setupEmergencyAccess({
    keys,
    emergencyKeyEncrypted,
    fileKeys,
    skippedFileIds: skipped.map((file) => file.id),
  });
  return {
    keys: { emergencyKey, emergencyKeyRef: emergencyKeyEncrypted },
    skipped: skipped.map((file) => file.filename),
  };
}

/** For version 1: is this the phrase the owner's contacts already have? Null if we can't tell. */
export async function isCurrentPhrase(
  phrase: string,
  status: EmergencyAccessStatus,
  emergencyKey: CryptoKey | null
): Promise<boolean | null> {
  if (status.version !== 1 || !status.emergencyKeySalt || !emergencyKey) return null;
  return isSameKey(await importAesKey(await deriveLegacyKey(phrase, status.emergencyKeySalt)), emergencyKey);
}

/** Open a vault as an emergency contact. Returns the emergency key. */
export async function openVaultAsContact(ownerEmail: string, phrase: string): Promise<CryptoKey> {
  const prelogin = await emergencyAccessApi.prelogin(ownerEmail);

  if (prelogin.authVersion === 1) {
    const session = await emergencyAccessApi.signInLegacy(ownerEmail, phrase);
    setAccessToken(session.accessToken);
    return importAesKey(await deriveLegacyKey(phrase, session.emergencyKeySalt));
  }

  const { loginKey, wrappingKey } = await deriveSecretKeys('emergency', phrase, prelogin);
  const session = await emergencyAccessApi.signIn(ownerEmail, loginKey);
  setAccessToken(session.accessToken);
  return importAesKey(await unwrapKey(session, wrappingKey));
}
