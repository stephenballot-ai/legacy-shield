/** @jest-environment node */
import { decryptFile, encryptFile } from './fileEncryption';
import {
  deriveLegacyKey,
  deriveSecretKeys,
  importAesKey,
  protectKey,
  randomKey,
  unwrapKey,
  wrapKey,
  type SecretKind,
} from './protectedKey';

const SECRET = 'correct horse battery staple';
const SETTINGS = { loginSalt: '0f'.repeat(32), kdfIterations: 600_000 };

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const fromHex = (text: string) => Uint8Array.from(Buffer.from(text, 'hex'));

// Computed separately with Python's hashlib and hmac. If one of these changes,
// people can no longer sign in or open their documents.
const VECTORS: Record<SecretKind, { loginKey: string; wrappingKey: string }> = {
  account: {
    loginKey: 'c1d02f2c95dbd9d3612e406661189dc9bd566eb02e053a3b61d66d0feb65d503',
    wrappingKey: '90693100a0c1535ed37dc72277a2718ca37fcd79cc11eff9a5f8a33f698b9334',
  },
  emergency: {
    loginKey: '0a6d18a1612eeb2e0fc4c1080224eba53b1862bec7304a775737296932c70097',
    wrappingKey: 'b59c9378e4f4ef27711fe66e6f7bf74cde03b75ce25581bdbdc3669b90125802',
  },
};
const LEGACY_KEY = '7b77476caee6a6ef96db0f4e9fb3b8595c21791ba6c3124e2dc9bae79adfa30f';

describe.each(['account', 'emergency'] as const)('deriveSecretKeys for %s', (kind) => {
  it('derives the documented keys', async () => {
    const { loginKey, wrappingKey } = await deriveSecretKeys(kind, SECRET, SETTINGS);
    expect(loginKey).toBe(VECTORS[kind].loginKey);

    const key = randomKey();
    const expected = await importAesKey(fromHex(VECTORS[kind].wrappingKey));
    expect(hex(await unwrapKey(await wrapKey(key, wrappingKey), expected))).toBe(hex(key));
  });

  it('gives the same key for composed and combining characters', async () => {
    const composed = await deriveSecretKeys(kind, 'pässwörd für alle', SETTINGS);
    const combining = await deriveSecretKeys(kind, 'pässwörd für alle'.normalize('NFD'), SETTINGS);
    expect(combining.loginKey).toBe(composed.loginKey);
  });
});

describe('deriveSecretKeys', () => {
  it('ignores extra spaces in an unlock phrase, but not in a password', async () => {
    const typed = '  correct horse  battery\tstaple ';
    expect((await deriveSecretKeys('emergency', typed, SETTINGS)).loginKey).toBe(VECTORS.emergency.loginKey);
    expect((await deriveSecretKeys('account', typed, SETTINGS)).loginKey).not.toBe(VECTORS.account.loginKey);
  });

  it.each([
    ['too few rounds', { ...SETTINGS, kdfIterations: 599_999 }],
    ['too many rounds', { ...SETTINGS, kdfIterations: 5_000_001 }],
    ['no rounds', { ...SETTINGS, kdfIterations: undefined as unknown as number }],
    ['a short salt', { ...SETTINGS, loginSalt: '0f' }],
    ['an empty salt', { ...SETTINGS, loginSalt: '' }],
  ])('refuses %s', async (_name, settings) => {
    await expect(deriveSecretKeys('account', SECRET, settings)).rejects.toThrow('unsafe login settings');
  });
});

describe('protectKey', () => {
  it('protects a key that only the right secret opens', async () => {
    const key = randomKey();
    const stored = await protectKey('account', SECRET, key);
    const open = async (kind: SecretKind, secret: string) =>
      unwrapKey(stored, (await deriveSecretKeys(kind, secret, stored)).wrappingKey);

    expect(hex(await open('account', SECRET))).toBe(hex(key));
    await expect(open('account', 'wrong password')).rejects.toThrow();
    await expect(open('emergency', SECRET)).rejects.toThrow();
  });

  it('gives the server exactly these values, in the format it accepts', async () => {
    expect(await protectKey('account', SECRET, randomKey())).toEqual({
      loginSalt: expect.stringMatching(/^[0-9a-f]{64}$/),
      kdfIterations: 600_000,
      loginKey: expect.stringMatching(/^[0-9a-f]{64}$/),
      wrappedKey: expect.stringMatching(/^[A-Za-z0-9+/]{64}$/),
      wrappedKeyIv: expect.stringMatching(/^[A-Za-z0-9+/]{16}$/),
    });
  });

  it('uses a new salt every time', async () => {
    const key = randomKey();
    const [a, b] = await Promise.all([protectKey('account', SECRET, key), protectKey('account', SECRET, key)]);
    expect(a.loginSalt).not.toBe(b.loginSalt);
    expect(a.loginKey).not.toBe(b.loginKey);
  });
});

describe('deriveLegacyKey', () => {
  it('still derives the version 1 key', async () => {
    expect(hex(await deriveLegacyKey(SECRET, 'ab'.repeat(32)))).toBe(LEGACY_KEY);
  });

  it('opens a file from before the upgrade with the upgraded keys', async () => {
    const before = await importAesKey(fromHex(LEGACY_KEY));
    const file = await encryptFile(new File(['from before'], 'old.txt'), before);

    const stored = await protectKey('account', SECRET, await deriveLegacyKey(SECRET, 'ab'.repeat(32)));
    const { wrappingKey } = await deriveSecretKeys('account', SECRET, stored);
    const after = await importAesKey(await unwrapKey(stored, wrappingKey));

    const content = await decryptFile(
      file.encryptedBlob, file.ownerEncryptedKey, file.ownerIV, file.iv, file.authTag, after
    );
    expect(new TextDecoder().decode(content)).toBe('from before');
  });
});
