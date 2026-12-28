import type { FileCategory } from '@legacy-shield/shared';
import { useCryptoStore } from '@/store/cryptoStore';
import { filesApi } from './api/files';
import { encryptFile } from './crypto/fileEncryption';

/** Encrypt a document and upload it. */
export async function encryptAndUpload(
  file: File,
  details: { category?: FileCategory | null; tags?: string[] },
  onEncrypted?: () => void
) {
  // Read all keys at once, for each document. They can change during a longer upload,
  // and the server must know which emergency key this document was encrypted with.
  const { masterKey, emergencyKey, emergencyKeyRef } = useCryptoStore.getState();
  if (!masterKey) throw new Error('Your vault is locked. Unlock it and try again.');

  const { encryptedBlob, ...encrypted } = await encryptFile(file, masterKey, emergencyKey ?? undefined);
  onEncrypted?.();

  const mimeType = file.type || 'application/octet-stream';
  const { uploadUrl, ...result } = await filesApi.uploadFile({
    filename: file.name,
    fileSizeBytes: file.size,
    mimeType,
    ...details,
    ...encrypted,
    emergencyKeyRef,
  });
  await filesApi.uploadToPresignedUrl(uploadUrl, encryptedBlob, result.fileId);
  return { ...result, authTag: encrypted.authTag };
}
