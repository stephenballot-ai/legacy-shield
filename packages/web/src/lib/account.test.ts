/** @jest-environment node */
import {
  changePassword, deleteAccount, isSameKey, NothingOpensError, register, sealEmergencyKey, signIn, unlock, WrongPasswordError,
  type SignedIn,
} from './account';
import { authApi, type SessionResponse, type UnlockData } from './api/auth';
import { ApiError, setExpectedUser } from './api/client';
import { filesApi } from './api/files';
import { deleteAccount as deleteAccountRequest } from './api/users';
import { encryptFile } from './crypto/fileEncryption';
import { deriveLegacyKey, importAesKey, protectKey, randomKey } from './crypto/protectedKey';

jest.mock('./api/auth', () => ({
  authApi: {
    prelogin: jest.fn(), login: jest.fn(), verifyTwoFactor: jest.fn(), upgrade: jest.fn(), getKeys: jest.fn(),
    register: jest.fn(), changePassword: jest.fn(), logout: jest.fn(),
  },
}));
jest.mock('./api/files', () => ({ filesApi: { listFileKeys: jest.fn() } }));
jest.mock('./api/users', () => ({ deleteAccount: jest.fn() }));

jest.mock('./api/client', () => ({ ...jest.requireActual('./api/client'), setExpectedUser: jest.fn() }));

const api = jest.mocked(authApi);
const EMAIL = 'someone@example.com';
const PASSWORD = 'Correct password 1';
const SALT = 'ab'.repeat(32);
const LONG = 'A very long passphrase 1 '.repeat(4); // over 72 bytes

const session = (data: UnlockData) => ({ accessToken: 't', user: { id: '1' }, ...data }) as unknown as SessionResponse;
const legacy = (emergencyKeyEncrypted: string | null = null): UnlockData => ({ authVersion: 1, salt: SALT, emergencyKeyEncrypted });
const legacyKey = async (password: string) => importAesKey(await deriveLegacyKey(password, SALT));
const apiError = (status: number, code: string) => new ApiError(status, code);

/** A document as the server stores it, uploaded after typing this password. */
async function documentMadeWith(password: string) {
  const { ownerEncryptedKey, ownerIV } = await encryptFile(new File(['x'], 'x'), await legacyKey(password));
  return { id: 'x', filename: 'x', ownerEncryptedKey, ownerIV, emergencyEncryptedKey: null, emergencyIV: null };
}

beforeEach(() => {
  jest.resetAllMocks();
  api.logout.mockResolvedValue({ success: true });
  api.upgrade.mockResolvedValue({ success: true });
  api.prelogin.mockResolvedValue({ authVersion: 1 });
  api.login.mockResolvedValue(session(legacy()));
});

describe('signIn', () => {
  it('never sends the password of a version 2 account', async () => {
    const masterKey = randomKey();
    const keys = await protectKey('account', PASSWORD, masterKey);
    api.prelogin.mockResolvedValue({ authVersion: 2, loginSalt: keys.loginSalt, kdfIterations: keys.kdfIterations });
    api.login.mockResolvedValue(session({ ...keys, authVersion: 2, emergencyKeyEncrypted: null }));

    const result = (await signIn(EMAIL, PASSWORD)) as SignedIn;

    expect(await isSameKey(result.keys.masterKey, await importAesKey(masterKey))).toBe(true);
    expect(api.upgrade).not.toHaveBeenCalled();
    const sent = JSON.stringify([api.prelogin.mock.calls, api.login.mock.calls]);
    expect(sent).toContain(keys.loginKey);
    expect(sent).not.toContain(PASSWORD);
    expect(setExpectedUser).toHaveBeenCalledWith('1');
  });

  it('upgrades a version 1 account and keeps its master and emergency keys', async () => {
    const emergencyKey = randomKey();
    api.login.mockResolvedValue(session(legacy(await sealEmergencyKey(emergencyKey, await legacyKey(PASSWORD)))));

    const { keys } = (await signIn(EMAIL, PASSWORD)) as SignedIn;

    expect(await isSameKey(keys.masterKey, await legacyKey(PASSWORD))).toBe(true);
    expect(await isSameKey(keys.emergencyKey!, await importAesKey(emergencyKey))).toBe(true);
    expect(api.upgrade).toHaveBeenCalledTimes(1);

    // What we uploaded must open the vault next time
    api.getKeys.mockResolvedValue({ ...api.upgrade.mock.calls[0][0].keys, authVersion: 2, emergencyKeyEncrypted: null });
    expect(await isSameKey((await unlock(PASSWORD)).masterKey, keys.masterKey)).toBe(true);
  });

  it('upgrades only after the 2FA code', async () => {
    api.login.mockResolvedValue({ requiresTwoFactor: true, tempToken: 'temp' });
    api.verifyTwoFactor.mockResolvedValue(session(legacy()));

    const pending = (await signIn(EMAIL, PASSWORD)) as { withCode: (code: string) => Promise<SignedIn> };
    expect(api.upgrade).not.toHaveBeenCalled();

    await pending.withCode('123456');
    expect(api.verifyTwoFactor).toHaveBeenCalledWith('123456', 'temp');
    expect(api.upgrade).toHaveBeenCalledTimes(1);
  });

  it('uses the new keys when another device upgraded first', async () => {
    const keys = await protectKey('account', PASSWORD, await deriveLegacyKey(PASSWORD, SALT));
    api.upgrade.mockRejectedValue(apiError(409, 'ALREADY_UPGRADED'));
    api.getKeys.mockResolvedValue({ ...keys, authVersion: 2, emergencyKeyEncrypted: null });

    const result = (await signIn(EMAIL, PASSWORD)) as SignedIn;
    expect(await isSameKey(result.keys.masterKey, await legacyKey(PASSWORD))).toBe(true);
  });

  it('still signs in when the upgrade fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    api.upgrade.mockRejectedValue(apiError(500, 'INTERNAL_ERROR'));

    const result = (await signIn(EMAIL, PASSWORD)) as SignedIn;
    expect(await isSameKey(result.keys.masterKey, await legacyKey(PASSWORD))).toBe(true);
  });

  describe('with a password the server cannot fully check', () => {
    const typo = `${LONG}x`;
    const signInWith = async (password: string, madeWith: string[]) => {
      jest.mocked(filesApi.listFileKeys).mockResolvedValue({ files: await Promise.all(madeWith.map(documentMadeWith)) });
      // As the server does: the part it can check is right
      api.upgrade.mockImplementation(async ({ keyConfirmed }) => {
        if (!keyConfirmed) throw apiError(400, 'KEY_NOT_CONFIRMED');
        return { success: true };
      });
      await signIn(EMAIL, password);
      return api.upgrade.mock.calls.map(([data]) => data.keyConfirmed);
    };

    it('upgrades when the key opens every document', async () => {
      expect(await signInWith(LONG, [LONG, LONG])).toEqual([true]);
    });

    it('refuses a mistyped end that opens nothing, and signs out', async () => {
      await expect(signInWith(typo, [LONG])).rejects.toThrow(NothingOpensError);
      expect(api.logout).toHaveBeenCalled();
      expect(api.upgrade.mock.calls.every(([data]) => !data.keyConfirmed)).toBe(true);
    });

    it('refuses a mistyped end also when the upgrade request gets lost', async () => {
      jest.mocked(filesApi.listFileKeys).mockResolvedValue({ files: [await documentMadeWith(LONG)] });
      api.upgrade.mockRejectedValue(new Error('offline'));
      await expect(signIn(EMAIL, typo)).rejects.toThrow(NothingOpensError);
    });

    it('does not upgrade to a typo that was used for a document before', async () => {
      expect(await signInWith(typo, [typo, LONG])).toEqual([undefined]);
    });

    it('does not upgrade without documents to check', async () => {
      expect(await signInWith(LONG, [])).toEqual([undefined]);
    });

    it('still signs in when the only document was already broken', async () => {
      const broken = { ...(await documentMadeWith(LONG)), ownerIV: '__MISSING_IV__' };
      jest.mocked(filesApi.listFileKeys).mockResolvedValue({ files: [broken] });
      api.upgrade.mockRejectedValue(apiError(400, 'KEY_NOT_CONFIRMED'));
      const result = (await signIn(EMAIL, LONG)) as SignedIn;
      expect(await isSameKey(result.keys.masterKey, await legacyKey(LONG))).toBe(true);
    });

    it('does not unlock an empty vault with a wrong password', async () => {
      jest.mocked(filesApi.listFileKeys).mockResolvedValue({ files: [] });
      api.getKeys.mockResolvedValue(legacy());
      api.upgrade.mockRejectedValue(apiError(401, 'INVALID_CREDENTIALS'));
      await expect(unlock(LONG)).rejects.toThrow(WrongPasswordError);
    });
  });
});

describe('unlock', () => {
  it('refuses a wrong password for a version 2 account', async () => {
    const keys = await protectKey('account', PASSWORD, randomKey());
    api.getKeys.mockResolvedValue({ ...keys, authVersion: 2, emergencyKeyEncrypted: null });
    await expect(unlock('Wrong password 1')).rejects.toThrow(WrongPasswordError);
  });

  it('refuses a wrong password for a version 1 account', async () => {
    api.getKeys.mockResolvedValue(legacy());
    api.upgrade.mockRejectedValue(apiError(401, 'INVALID_CREDENTIALS'));
    await expect(unlock('Wrong password 1')).rejects.toThrow(WrongPasswordError);
  });

  it('does not unlock when the server could not check the password', async () => {
    api.getKeys.mockResolvedValue(legacy());
    api.upgrade.mockRejectedValue(apiError(500, 'INTERNAL_ERROR'));
    await expect(unlock(PASSWORD)).rejects.toThrow(ApiError);
  });
});

describe('register', () => {
  it('sends no password and signs in with a random master key', async () => {
    api.login.mockImplementation(async () =>
      session({ ...api.register.mock.calls[0][1], authVersion: 2, emergencyKeyEncrypted: null })
    );
    const { keys } = await register(EMAIL, PASSWORD);

    const sent = api.register.mock.calls[0][1];
    api.getKeys.mockResolvedValue({ ...sent, authVersion: 2, emergencyKeyEncrypted: null });
    expect(await isSameKey((await unlock(PASSWORD)).masterKey, keys.masterKey)).toBe(true);
    expect(JSON.stringify([api.register.mock.calls, api.login.mock.calls])).not.toContain(PASSWORD);
  });
});

describe('changePassword', () => {
  it('protects the same master key with the new password', async () => {
    const masterKey = randomKey();
    const old = await protectKey('account', PASSWORD, masterKey);
    api.getKeys.mockResolvedValue({ ...old, authVersion: 2, emergencyKeyEncrypted: null });

    await changePassword(PASSWORD, 'Another password 2');

    const sent = api.changePassword.mock.calls[0][0] as { loginKey: string; keys: typeof old };
    expect(sent.loginKey).toBe(old.loginKey);
    api.getKeys.mockResolvedValue({ ...sent.keys, authVersion: 2, emergencyKeyEncrypted: null });
    expect(await isSameKey((await unlock('Another password 2')).masterKey, await importAesKey(masterKey))).toBe(true);
    await expect(unlock(PASSWORD)).rejects.toThrow(WrongPasswordError);
  });

  it('keeps the master key of an account that is still on version 1', async () => {
    api.getKeys.mockResolvedValue(legacy());
    await changePassword(PASSWORD, 'Another password 2');

    const sent = api.changePassword.mock.calls[0][0] as { password: string; keys: Awaited<ReturnType<typeof protectKey>> };
    expect(sent.password).toBe(PASSWORD);
    expect(JSON.stringify(sent)).not.toContain('Another password 2');
    api.getKeys.mockResolvedValue({ ...sent.keys, authVersion: 2, emergencyKeyEncrypted: null });
    expect(await isSameKey((await unlock('Another password 2')).masterKey, await legacyKey(PASSWORD))).toBe(true);
  });

  it('changes nothing if the current password is wrong', async () => {
    const keys = await protectKey('account', PASSWORD, randomKey());
    api.getKeys.mockResolvedValue({ ...keys, authVersion: 2, emergencyKeyEncrypted: null });
    await expect(changePassword('Wrong password 1', 'Another password 2')).rejects.toThrow(WrongPasswordError);
    expect(api.changePassword).not.toHaveBeenCalled();
  });
});

describe('deleteAccount', () => {
  it('sends no password for a version 2 account', async () => {
    const keys = await protectKey('account', PASSWORD, randomKey());
    api.getKeys.mockResolvedValue({ ...keys, authVersion: 2, emergencyKeyEncrypted: null });
    await deleteAccount(PASSWORD, 'DELETE MY ACCOUNT');
    expect(deleteAccountRequest).toHaveBeenCalledWith({ loginKey: keys.loginKey }, 'DELETE MY ACCOUNT');
  });
});
