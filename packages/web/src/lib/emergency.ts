/**
 * Emergency access: setting an unlock phrase, and opening a vault with one.
 * The phrase itself is never sent. See docs/account-keys.md.
 */
import { isSameKey, sealEmergencyKey, type VaultKeys } from './account';
import { emergencyAccessApi, type EmergencyAccessStatus, type SetupEmergencyAccessParams } from './api/emergencyAccess';
import { setAccessToken, setExpectedUser } from './api/client';
import { filesApi, type FileKey } from './api/files';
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

export interface PreparedSetup {
  /** Names of documents that none of our keys open. Contacts will not be able to open them */
  skipped: string[];
  /** Nothing is changed until this is called. Returns the new emergency key */
  save: () => Promise<Pick<VaultKeys, 'emergencyKey' | 'emergencyKeyRef'>>;
}

/**
 * Make a new emergency key, and encrypt the key of every document with it. The
 * server saves all of it at once, so there is never a half-finished setup.
 */
export async function prepareEmergencyAccess(
  phrase: string,
  { masterKey, emergencyKey: current }: { masterKey: CryptoKey; emergencyKey: CryptoKey | null }
): Promise<PreparedSetup> {
  const raw = randomKey();
  const emergencyKey = await importAesKey(raw);
  const [keys, emergencyKeyEncrypted, { files }] = await Promise.all([
    protectKey('emergency', phrase, raw),
    sealEmergencyKey(raw, masterKey),
    filesApi.listFileKeys(),
  ]);

  const fileKeys: SetupEmergencyAccessParams['fileKeys'] = [];
  const skipped: FileKey[] = [];
  for (const file of files) {
    try {
      const contacts = await reencryptFileKey(file.ownerEncryptedKey, file.ownerIV, masterKey, emergencyKey);
      fileKeys.push({ fileId: file.id, emergencyEncryptedKey: contacts.encryptedKey, emergencyIV: contacts.iv });
      continue;
    } catch {
      // The owner's copy is broken. The contacts' copy may still be good.
    }
    try {
      if (!current || !file.emergencyEncryptedKey || !file.emergencyIV) throw new Error('No other copy');
      const copyFor = (key: CryptoKey) =>
        reencryptFileKey(file.emergencyEncryptedKey!, file.emergencyIV!, current, key);
      const [contacts, owner] = [await copyFor(emergencyKey), await copyFor(masterKey)];
      fileKeys.push({
        fileId: file.id,
        emergencyEncryptedKey: contacts.encryptedKey,
        emergencyIV: contacts.iv,
        ownerEncryptedKey: owner.encryptedKey,
        ownerIV: owner.iv,
      });
    } catch {
      skipped.push(file);
    }
  }

  return {
    skipped: skipped.map((file) => file.filename),
    save: async () => {
      await emergencyAccessApi.setupEmergencyAccess({
        keys,
        emergencyKeyEncrypted,
        fileKeys,
        skippedFileIds: skipped.map((file) => file.id),
      });
      return { emergencyKey, emergencyKeyRef: emergencyKeyEncrypted };
    },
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
    setExpectedUser(session.userId);
    return importAesKey(await deriveLegacyKey(phrase, session.emergencyKeySalt));
  }

  const { loginKey, wrappingKey } = await deriveSecretKeys('emergency', phrase, prelogin);
  const session = await emergencyAccessApi.signIn(ownerEmail, loginKey);
  setAccessToken(session.accessToken);
  setExpectedUser(session.userId);
  return importAesKey(await unwrapKey(session, wrappingKey));
}
