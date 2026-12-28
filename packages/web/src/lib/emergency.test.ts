/** @jest-environment node */
import { isSameKey, sealEmergencyKey } from './account';
import { emergencyAccessApi } from './api/emergencyAccess';
import { filesApi } from './api/files';
import { decryptFile, encryptFile } from './crypto/fileEncryption';
import { deriveLegacyKey, importAesKey, randomKey } from './crypto/protectedKey';
import { isCurrentPhrase, openVaultAsContact, setUpEmergencyAccess } from './emergency';

jest.mock('./api/emergencyAccess', () => ({
  emergencyAccessApi: { prelogin: jest.fn(), signIn: jest.fn(), signInLegacy: jest.fn(), setupEmergencyAccess: jest.fn() },
}));
jest.mock('./api/files', () => ({ filesApi: { listFileKeys: jest.fn() } }));

const api = jest.mocked(emergencyAccessApi);
const EMAIL = 'owner@example.com';
const PHRASE = 'blue bicycle under the old oak';
const SALT = 'cd'.repeat(32);

beforeEach(() => jest.resetAllMocks());

describe('setUpEmergencyAccess', () => {
  it('lets a contact open every document with the phrase, without sending it', async () => {
    const masterKey = await importAesKey(randomKey());
    const document = await encryptFile(new File(['the will'], 'will.txt'), masterKey);
    const broken = await encryptFile(new File(['x'], 'x'), await importAesKey(randomKey()));
    jest.mocked(filesApi.listFileKeys).mockResolvedValue({
      files: [
        { id: 'a', filename: 'will.txt', ...document },
        { id: 'b', filename: 'broken.txt', ...broken },
        { id: 'c', filename: 'no-iv.txt', ...document, ownerIV: '__MISSING_IV__' },
      ],
    });

    const { keys, skipped } = await setUpEmergencyAccess(PHRASE, masterKey);

    expect(skipped).toEqual(['broken.txt', 'no-iv.txt']);
    const sent = api.setupEmergencyAccess.mock.calls[0][0];
    expect(sent.fileKeys.map((f) => f.fileId)).toEqual(['a']);
    expect(sent.skippedFileIds).toEqual(['b', 'c']);
    expect(sent.emergencyKeyEncrypted).toBe(keys.emergencyKeyRef);
    expect(JSON.stringify(sent)).not.toContain(PHRASE);

    // Now as the contact, typing it from paper
    api.prelogin.mockResolvedValue({ authVersion: 2, loginSalt: sent.keys.loginSalt, kdfIterations: sent.keys.kdfIterations });
    api.signIn.mockResolvedValue({ accessToken: 't', ...sent.keys });
    const emergencyKey = await openVaultAsContact(EMAIL, ` ${PHRASE}  `);

    expect(api.signIn).toHaveBeenCalledWith(EMAIL, sent.keys.loginKey);
    const [{ emergencyEncryptedKey, emergencyIV }] = sent.fileKeys;
    const content = await decryptFile(
      document.encryptedBlob, emergencyEncryptedKey, emergencyIV, document.iv, document.authTag, emergencyKey
    );
    expect(new TextDecoder().decode(content)).toBe('the will');
  });
});

describe('a phrase from before version 2', () => {
  it('still opens the vault', async () => {
    api.prelogin.mockResolvedValue({ authVersion: 1 });
    api.signInLegacy.mockResolvedValue({ accessToken: 't', emergencyKeySalt: SALT });
    const key = await openVaultAsContact(EMAIL, PHRASE);
    expect(await isSameKey(key, await importAesKey(await deriveLegacyKey(PHRASE, SALT)))).toBe(true);
  });

  it('is recognised when the owner sets it again', async () => {
    const status = { isSetUp: true, version: 1 as const, contactCount: 1, setupAt: null, emergencyKeySalt: SALT };
    const current = await importAesKey(await deriveLegacyKey(PHRASE, SALT));
    expect(await isCurrentPhrase(PHRASE, status, current)).toBe(true);
    expect(await isCurrentPhrase('another phrase', status, current)).toBe(false);
    expect(await isCurrentPhrase(PHRASE, status, null)).toBeNull();
    expect(await isCurrentPhrase(PHRASE, { ...status, version: 2 }, current)).toBeNull();
  });
});

it('seals the emergency key in the format the server accepts', async () => {
  const sealed = await sealEmergencyKey(randomKey(), await importAesKey(randomKey()));
  expect(sealed).toMatch(/^[A-Za-z0-9+/]{64}:[A-Za-z0-9+/]{16}$/);
});
