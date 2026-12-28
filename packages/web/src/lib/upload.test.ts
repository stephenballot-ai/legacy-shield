/** @jest-environment node */
import { useCryptoStore } from '@/store/cryptoStore';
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

it('uploads nothing when the vault is locked', async () => {
  uploadFile.mockClear();
  useCryptoStore.getState().clearKeys();
  await expect(encryptAndUpload(new File(['x'], 'x'), {})).rejects.toThrow('locked');
  expect(uploadFile).not.toHaveBeenCalled();
});
