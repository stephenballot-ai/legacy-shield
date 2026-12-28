import type { FileCategory } from '@legacy-shield/shared';
import { useCryptoStore } from '@/store/cryptoStore';
import { ApiError } from './api/client';
import { filesApi } from './api/files';
import { encryptFile } from './crypto/fileEncryption';

type Details = { category?: FileCategory | null; tags?: string[] };

/** Encrypt a document and upload it. */
export async function encryptAndUpload(file: File, details: Details, onEncrypted?: () => void) {
  const { emergencyKeyRef } = useCryptoStore.getState();
  try {
    return await attempt(file, details, onEncrypted);
  } catch (err) {
    // The unlock phrase was set again in this tab while we were busy: use the new key.
    const changedHere = useCryptoStore.getState().emergencyKeyRef !== emergencyKeyRef;
    if (err instanceof ApiError && err.code === 'KEYS_CHANGED' && changedHere) return attempt(file, details);
    throw err;
  }
}

async function attempt(file: File, details: Details, onEncrypted?: () => void) {
  // Read all keys at once, for each document. They can change during a longer upload,
  // and the server must know which emergency key this document was encrypted with.
  const { masterKey, emergencyKey, emergencyKeyRef } = useCryptoStore.getState();
  if (!masterKey) throw new Error('Your vault is locked. Unlock it and try again.');

  const { encryptedBlob, ...encrypted } = await encryptFile(file, masterKey, emergencyKey ?? undefined);
  onEncrypted?.();

  const { uploadUrl, ...result } = await filesApi.uploadFile({
    filename: file.name,
    fileSizeBytes: file.size,
    mimeType: file.type || 'application/octet-stream',
    ...details,
    ...encrypted,
    emergencyKeyRef,
  });
  await filesApi.uploadToPresignedUrl(uploadUrl, encryptedBlob, result.fileId);
  return { ...result, authTag: encrypted.authTag };
}
