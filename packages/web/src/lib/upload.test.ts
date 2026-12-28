/** @jest-environment node */
import { useCryptoStore } from '@/store/cryptoStore';
import { ApiError } from './api/client';
import { filesApi } from './api/files';
import { canOpenFileKey } from './crypto/fileEncryption';
import { importAesKey, randomKey } from './crypto/protectedKey';
import { encryptAndUpload } from './upload';

jest.mock('./api/files', () => ({ filesApi: { uploadFile: jest.fn(), uploadToPresignedUrl: jest.fn() } }));
const uploadFile = jest.mocked(filesApi.uploadFile);

it('names the emergency key that the document was really encrypted with', async () => {
  const [masterKey, first, second] = await Promise.all([1, 2, 3].map(async () => importAesKey(randomKey())));
  uploadFile.mockResolvedValue({ fileId: '1', uploadUrl: '' });
  const setKeys = useCryptoStore.getState().setKeys;
  const file = new File(['x'], 'x');

  // The phrase changes while the first document is being encrypted
  setKeys({ masterKey, emergencyKey: first, emergencyKeyRef: 'first' });
  await encryptAndUpload(file, {}, () => setKeys({ emergencyKey: second, emergencyKeyRef: 'second' }));
  await encryptAndUpload(file, {});

  const sent = uploadFile.mock.calls.map(([data]) => data);
  expect(sent.map((data) => data.emergencyKeyRef)).toEqual(['first', 'second']);
  expect(await canOpenFileKey(sent[0].emergencyEncryptedKey!, sent[0].emergencyIV!, first)).toBe(true);
  expect(await canOpenFileKey(sent[1].emergencyEncryptedKey!, sent[1].emergencyIV!, second)).toBe(true);
});

it('starts over with the new key if the phrase was set again meanwhile', async () => {
  const [masterKey, first, second] = await Promise.all([1, 2, 3].map(async () => importAesKey(randomKey())));
  const { setKeys } = useCryptoStore.getState();
  setKeys({ masterKey, emergencyKey: first, emergencyKeyRef: 'first' });
  uploadFile.mockReset();
  uploadFile.mockImplementationOnce(async () => {
    setKeys({ emergencyKey: second, emergencyKeyRef: 'second' });
    throw new ApiError(409, 'KEYS_CHANGED');
  });
  uploadFile.mockResolvedValueOnce({ fileId: '1', uploadUrl: '' });

  await encryptAndUpload(new File(['x'], 'x'), {});
  const sent = uploadFile.mock.calls[1][0];
  expect(sent.emergencyKeyRef).toBe('second');
  expect(await canOpenFileKey(sent.emergencyEncryptedKey!, sent.emergencyIV!, second)).toBe(true);

  // Changed on another device: this tab can't know the new key
  uploadFile.mockRejectedValue(new ApiError(409, 'KEYS_CHANGED'));
  await expect(encryptAndUpload(new File(['x'], 'x'), {})).rejects.toThrow(ApiError);
  expect(uploadFile).toHaveBeenCalledTimes(3);
});

it('uploads nothing when the vault is locked', async () => {
  uploadFile.mockClear();
  useCryptoStore.getState().clearKeys();
  await expect(encryptAndUpload(new File(['x'], 'x'), {})).rejects.toThrow('locked');
  expect(uploadFile).not.toHaveBeenCalled();
});
