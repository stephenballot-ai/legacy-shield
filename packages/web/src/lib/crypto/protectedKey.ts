/**
 * Protected keys: turns a password or unlock phrase into a login key (sent to
 * the server) and a wrapping key (never sent) that protects a random key.
 *
 * Design and migration: docs/account-keys.md
 */
import { arrayBufferToBase64, base64ToArrayBuffer } from './fileEncryption';

const KDF_ITERATIONS = 600_000;
/** Limits for what the server may ask for. Too few rounds would make the login key easy to guess from. */
const MAX_KDF_ITERATIONS = 5_000_000;
const LEGACY_KDF_ITERATIONS = 100_000;

/** A password opens the owner's vault, an unlock phrase opens it for an emergency contact. */
export type SecretKind = 'account' | 'emergency';

export interface KdfSettings {
  loginSalt: string; // Hex
  kdfIterations: number;
}

export interface WrappedKey {
  wrappedKey: string; // Base64
  wrappedKeyIv: string; // Base64
}

/** Everything the server stores. It hashes the login key first. */
export interface ProtectedKey extends KdfSettings, WrappedKey {
  loginKey: string; // Hex
}

type Bytes = Uint8Array<ArrayBuffer>;

const encode = (text: string) => new TextEncoder().encode(text) as Bytes;
const toHex = (bytes: Bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16)) as Bytes;

async function pbkdf2(secret: string, salt: Bytes, iterations: number): Promise<Bytes> {
  const material = await crypto.subtle.importKey('raw', encode(secret), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, 256)
  );
}

async function hkdf(secret: Bytes, info: string): Promise<Bytes> {
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encode(info) },
      material,
      256
    )
  );
}

/** Make a key ready to encrypt and decrypt with. It cannot be exported again. */
export const importAesKey = (raw: Bytes) =>
  crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

export const randomKey = () => crypto.getRandomValues(new Uint8Array(32)) as Bytes;

/** The same secret typed on another keyboard must give the same key. Phrases are often typed from paper. */
function normalize(kind: SecretKind, secret: string): string {
  const text = secret.normalize('NFKC');
  return kind === 'emergency' ? text.trim().replace(/\s+/g, ' ') : text;
}

/** Derive the login key and the wrapping key. The secret itself goes no further than this. */
export async function deriveSecretKeys(
  kind: SecretKind,
  secret: string,
  { loginSalt, kdfIterations }: KdfSettings
): Promise<{ loginKey: string; wrappingKey: CryptoKey }> {
  if (!(kdfIterations >= KDF_ITERATIONS && kdfIterations <= MAX_KDF_ITERATIONS) || !/^[0-9a-f]{64}$/.test(loginSalt)) {
    throw new Error('The server sent unsafe login settings, so nothing you typed was used.');
  }
  const stretched = await pbkdf2(normalize(kind, secret), fromHex(loginSalt), kdfIterations);
  return {
    loginKey: toHex(await hkdf(stretched, `legacyshield/${kind}/login-key/v2`)),
    wrappingKey: await importAesKey(await hkdf(stretched, `legacyshield/${kind}/wrapping-key/v2`)),
  };
}

/** Decrypt a protected key. Throws if the secret was wrong. */
export async function unwrapKey({ wrappedKey, wrappedKeyIv }: WrappedKey, wrappingKey: CryptoKey): Promise<Bytes> {
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToArrayBuffer(wrappedKeyIv) },
      wrappingKey,
      base64ToArrayBuffer(wrappedKey)
    )
  );
}

/** Encrypt a key with another key. */
export async function wrapKey(key: Bytes, wrappingKey: CryptoKey): Promise<WrappedKey> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrappingKey, key);
  return { wrappedKey: arrayBufferToBase64(wrapped), wrappedKeyIv: arrayBufferToBase64(iv) };
}

/** Protect a key with a password or unlock phrase, using a fresh salt. */
export async function protectKey(kind: SecretKind, secret: string, key: Bytes): Promise<ProtectedKey> {
  const settings = { loginSalt: toHex(randomKey()), kdfIterations: KDF_ITERATIONS };
  const { loginKey, wrappingKey } = await deriveSecretKeys(kind, secret, settings);
  const wrapped = await wrapKey(key, wrappingKey);

  // Losing this key would lose every document, so prove it can be recovered before anything is saved.
  if (toHex(await unwrapKey(wrapped, wrappingKey)) !== toHex(key)) {
    throw new Error('Could not protect your encryption key. Nothing was changed.');
  }
  return { ...settings, loginKey, ...wrapped };
}

/** Version 1 used this as the key itself, for the password and for the unlock phrase. */
export const deriveLegacyKey = (secret: string, salt: string) =>
  pbkdf2(secret, encode(salt), LEGACY_KDF_ITERATIONS);
