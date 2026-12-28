import bcrypt from 'bcrypt';
import cookieParser from 'cookie-parser';
import crypto from 'crypto';
import express from 'express';
import speakeasy from 'speakeasy';
import request from 'supertest';
import { clearTables, locks, prisma } from './fakePrisma';

process.env.JWT_SECRET = 'test-secret';

jest.mock('../src/lib/prisma', () => jest.requireActual('./fakePrisma'));
jest.mock('../src/middleware/rateLimit', () => {
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { loginLimiter: pass, preloginLimiter: pass, registerLimiter: pass, agentRegisterLimiter: pass, apiLimiter: pass };
});
jest.mock('express-rate-limit', () => () => (_req: unknown, _res: unknown, next: () => void) => next());
jest.mock('../src/lib/s3', () => ({
  getStorageKey: (user: string, file: string) => `${user}/${file}`,
  getBucket: () => 'bucket',
  generatePresignedUploadUrl: async () => 'url',
}));
jest.mock('../src/lib/email', () => ({
  sendWelcomeChecklistEmail: async () => true,
  sendVerificationEmail: async () => true,
  sendVaultAccessNotification: async () => true,
}));
jest.mock('../src/services/stripe', () => ({ getSubscriptionStatus: async () => ({}) }));

import agentRoutes from '../src/routes/agents';
import authRoutes from '../src/routes/auth';
import emergencyRoutes from '../src/routes/emergencyAccess';
import fileRoutes from '../src/routes/files';
import userRoutes from '../src/routes/users';

const app = express();
app.use(cookieParser(), express.json());
app.use('/auth', authRoutes);
app.use('/emergency-access', emergencyRoutes);
app.use('/files', fileRoutes);
app.use('/users', userRoutes);
app.use('/agents', agentRoutes);

const PASSWORD = 'Old password 1';
const PHRASE = 'blue bicycle under the old oak';
const EMAIL = 'someone@example.com';

const hex = () => crypto.randomBytes(32).toString('hex');
const base64 = (bytes: number) => crypto.randomBytes(bytes).toString('base64');
const newKeys = () => ({ loginSalt: hex(), kdfIterations: 600_000, loginKey: hex(), wrappedKey: base64(48), wrappedKeyIv: base64(12) });

const legacyUser = async (data = {}, password = PASSWORD) =>
  prisma.user.create({ data: { email: EMAIL, passwordHash: await bcrypt.hash(password, 4), keyDerivationSalt: hex(), ...data } });

const post = (path: string, body: object, token?: string) => {
  const req = request(app).post(path);
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req.send(body);
};
const signIn = async (secret: object, email = EMAIL) => (await post('/auth/login', { email, ...secret })).body.accessToken as string;
const register = async (email = EMAIL) => {
  const keys = newKeys();
  await post('/auth/register', { email, keys }).expect(201);
  return { keys, token: await signIn({ loginKey: keys.loginKey }, email) };
};
const user = () => prisma.user.rows[0];

beforeEach(clearTables);

describe('prelogin', () => {
  it('returns the stored settings of a version 2 account', async () => {
    const { keys } = await register();
    const { body } = await post('/auth/prelogin', { email: EMAIL }).expect(200);
    expect(body).toEqual({ authVersion: 2, loginSalt: keys.loginSalt, kdfIterations: 600_000 });
  });

  it('gives an unknown email a stable salt of its own', async () => {
    const ask = async (email: string) => (await post('/auth/prelogin', { email })).body;
    const first = await ask('nobody@example.com');
    expect(first).toEqual({ authVersion: 2, loginSalt: expect.stringMatching(/^[0-9a-f]{64}$/), kdfIterations: 600_000 });
    expect(await ask('nobody@example.com')).toEqual(first);
    expect(await ask('other@example.com')).not.toEqual(first);
  });

  it('does not hand out the salt of a version 1 account', async () => {
    await legacyUser();
    expect((await post('/auth/prelogin', { email: EMAIL })).body).toEqual({ authVersion: 1 });
  });
});

describe('register', () => {
  it('stores no password, and only a hash of the login key', async () => {
    const { keys } = await register();
    expect(user()).toMatchObject({ authVersion: 2, passwordHash: '', wrappedMasterKey: keys.wrappedKey });
    expect(JSON.stringify(user())).not.toContain(keys.loginKey);
  });

  it('refuses a page that still sends the password', async () => {
    const res = await post('/auth/register', { email: EMAIL, password: PASSWORD }).expect(400);
    expect(res.body.error.code).toBe('PAGE_OUT_OF_DATE');
    expect(prisma.user.rows).toHaveLength(0);
  });

  it.each([['too few rounds', { kdfIterations: 100_000 }], ['a bad login key', { loginKey: 'short' }], ['no wrapped key', { wrappedKey: '' }]])(
    'refuses %s',
    async (_name, change) => {
      await post('/auth/register', { email: EMAIL, keys: { ...newKeys(), ...change } }).expect(400);
    }
  );
});

describe('login', () => {
  it('returns the encrypted master key, and nothing may cache it', async () => {
    const { keys } = await register();
    const res = await post('/auth/login', { email: EMAIL, loginKey: keys.loginKey }).expect(200);
    expect(res.body).toMatchObject({ authVersion: 2, wrappedKey: keys.wrappedKey, wrappedKeyIv: keys.wrappedKeyIv });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('still accepts the password of a version 1 account', async () => {
    const { keyDerivationSalt } = await legacyUser();
    const { body } = await post('/auth/login', { email: EMAIL, password: PASSWORD }).expect(200);
    expect(body).toMatchObject({ authVersion: 1, salt: keyDerivationSalt });
  });

  it('never accepts a password for a version 2 account, even while the old hash is kept', async () => {
    const { keys } = await register();
    user().passwordHash = await bcrypt.hash(PASSWORD, 4);
    const res = await post('/auth/login', { email: EMAIL, password: PASSWORD }).expect(400);
    expect(res.body.error.code).toBe('PAGE_OUT_OF_DATE');
    await post('/auth/login', { email: EMAIL, loginKey: PASSWORD }).expect(400);
    await post('/auth/login', { email: EMAIL, loginKey: hex() }).expect(401);
    await post('/auth/login', { email: EMAIL, loginKey: keys.loginKey }).expect(200);
  });

  it('gives an unknown email the same answer as a wrong secret', async () => {
    await register();
    const wrong = await post('/auth/login', { email: EMAIL, loginKey: hex() });
    const unknown = await post('/auth/login', { email: 'nobody@example.com', loginKey: hex() });
    expect([unknown.status, unknown.body]).toEqual([wrong.status, wrong.body]);
  });

  it('gives no keys before the 2FA code', async () => {
    const { keys } = await register();
    const secret = speakeasy.generateSecret().base32;
    Object.assign(user(), { twoFactorEnabled: true, twoFactorSecret: secret });

    const pending = await post('/auth/login', { email: EMAIL, loginKey: keys.loginKey }).expect(200);
    expect(pending.body).toEqual({ requiresTwoFactor: true, tempToken: expect.any(String) });

    const code = speakeasy.totp({ secret, encoding: 'base32' });
    const done = await post('/auth/login/2fa', { code, tempToken: pending.body.tempToken }).expect(200);
    expect(done.body.wrappedKey).toBe(keys.wrappedKey);
  });

  it('finds an account that was stored without normalising the email', async () => {
    await legacyUser({ email: 'Some.One@Gmail.com' });
    await post('/auth/login', { email: 'some.one@gmail.com', password: PASSWORD }).expect(200);
  });

  it('does not take an underscore for any other character', async () => {
    await register('jan.devries@example.com');
    const { keys } = await register('jan_devries@example.com');
    expect((await post('/auth/prelogin', { email: 'jan_devries@example.com' })).body.loginSalt).toBe(keys.loginSalt);
    expect(prisma.user.rows).toHaveLength(2);
  });
});

describe('upgrade', () => {
  it('moves the account to version 2 in one step', async () => {
    await legacyUser();
    const token = await signIn({ password: PASSWORD });
    const keys = newKeys();
    await post('/auth/upgrade', { password: PASSWORD, keys }, token).expect(200);
    expect(user()).toMatchObject({ authVersion: 2, wrappedMasterKey: keys.wrappedKey });
    await post('/auth/login', { email: EMAIL, loginKey: keys.loginKey }).expect(200);
  });

  it('needs the right password', async () => {
    await legacyUser();
    const token = await signIn({ password: PASSWORD });
    await post('/auth/upgrade', { password: 'Wrong password 1', keys: newKeys() }, token).expect(401);
    expect(user().authVersion).toBe(1);
  });

  it('happens once, also when two tabs try at the same time', async () => {
    await legacyUser();
    const token = await signIn({ password: PASSWORD });
    const tries = await Promise.all([1, 2, 3].map(() => post('/auth/upgrade', { password: PASSWORD, keys: newKeys() }, token)));
    expect(tries.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  });

  it('refuses a password that bcrypt cannot check completely, unless the browser confirmed the key', async () => {
    const long = 'a'.repeat(72);
    await legacyUser({}, long);
    const token = await signIn({ password: long });
    const typo = `${long}typo`;
    const res = await post('/auth/upgrade', { password: typo, keys: newKeys() }, token).expect(400);
    expect(res.body.error.code).toBe('KEY_NOT_CONFIRMED');
    await post('/auth/upgrade', { password: long, keyConfirmed: true, keys: newKeys() }, token).expect(200);
  });
});

describe('password change', () => {
  it('replaces the login key, forgets the old password and signs out other devices', async () => {
    const { keys: old, token } = await register();
    Object.assign(user(), { passwordHash: await bcrypt.hash(PASSWORD, 4), keyDerivationSalt: hex() });
    const otherDevice = await signIn({ loginKey: old.loginKey });

    const keys = newKeys();
    await post('/auth/password/change', { loginKey: old.loginKey, keys }, token).expect(200);

    expect(user()).toMatchObject({ wrappedMasterKey: keys.wrappedKey, passwordHash: '', keyDerivationSalt: '' });
    await post('/auth/login', { email: EMAIL, loginKey: old.loginKey }).expect(401);
    await request(app).get('/auth/keys').set('Authorization', `Bearer ${otherDevice}`).expect(401);
    await request(app).get('/auth/keys').set('Authorization', `Bearer ${token}`).expect(200);
  });

  it('needs the current login key', async () => {
    const { token, keys } = await register();
    await post('/auth/password/change', { loginKey: hex(), keys: newKeys() }, token).expect(401);
    await post('/auth/password/change', { keys: newKeys() }, token).expect(401);
    expect(user().wrappedMasterKey).toBe(keys.wrappedKey);
  });

  it('lets only one of two simultaneous changes win', async () => {
    const { keys: old, token } = await register();
    const [a, b] = [newKeys(), newKeys()];
    const tries = await Promise.all([a, b].map((keys) => post('/auth/password/change', { loginKey: old.loginKey, keys }, token)));
    expect(tries.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = tries[0].status === 200 ? a : b;
    expect(user().wrappedMasterKey).toBe(winner.wrappedKey);
    await post('/auth/login', { email: EMAIL, loginKey: winner.loginKey }).expect(200);
  });

  it('refuses a very long version 1 password that the browser did not confirm', async () => {
    const long = 'a'.repeat(72);
    await legacyUser({}, long);
    const token = await signIn({ password: long });
    const res = await post('/auth/password/change', { password: `${long}typo`, keys: newKeys() }, token).expect(400);
    expect(res.body.error.code).toBe('KEY_NOT_CONFIRMED');
    expect(user().authVersion).toBe(1);
    await post('/auth/password/change', { password: long, keyConfirmed: true, keys: newKeys() }, token).expect(200);
  });

  it('refuses a page that still sends the passwords', async () => {
    const { token } = await register();
    const res = await post('/auth/password/change', { currentPassword: 'a', newPassword: 'b' }, token).expect(400);
    expect(res.body.error.code).toBe('PAGE_OUT_OF_DATE');
  });
});

describe('other things that need the password', () => {
  it('disables 2FA only with the right secret', async () => {
    const { keys, token } = await register();
    user().twoFactorEnabled = true;
    await post('/auth/2fa/disable', { loginKey: hex() }, token).expect(401);
    await post('/auth/2fa/disable', {}, token).expect(401);
    expect(user().twoFactorEnabled).toBe(true);
    await post('/auth/2fa/disable', { loginKey: keys.loginKey }, token).expect(200);
    expect(user().twoFactorEnabled).toBe(false);
  });

  it('deletes an account only with the right secret', async () => {
    const { keys, token } = await register();
    const del = (body: object) =>
      request(app).delete('/users/me').set('Authorization', `Bearer ${token}`).send({ confirmation: 'DELETE MY ACCOUNT', ...body });
    await del({}).expect(401);
    await del({ loginKey: hex() }).expect(401);
    await del({ password: PASSWORD }).expect(401);
    expect(prisma.user.rows).toHaveLength(1);
    await del({ loginKey: keys.loginKey }).expect(200);
    expect(prisma.user.rows).toHaveLength(0);
  });
});

describe('agents', () => {
  it('cannot read or change anything that opens the account', async () => {
    await register();
    const apiKey = 'ls_test';
    await prisma.managedAgent.create({
      data: { userId: user().id, apiKeyHash: crypto.createHash('sha256').update(apiKey).digest('hex') },
    });
    const before = { ...user() };
    const call = (method: 'get' | 'post' | 'patch' | 'delete', path: string, body = {}) =>
      request(app)[method](path).set('X-Api-Key', apiKey).send(body);

    for (const [method, path] of [
      ['get', '/auth/keys'], ['post', '/auth/upgrade'], ['post', '/auth/password/change'], ['post', '/auth/2fa/setup'],
      ['post', '/auth/2fa/confirm'], ['post', '/auth/2fa/disable'], ['post', '/auth/recovery/generate-codes'],
      ['post', '/emergency-access/setup'], ['get', '/emergency-access/status'], ['get', '/emergency-access/contacts'],
      ['post', '/emergency-access/contacts'], ['delete', '/emergency-access/contacts/1'], ['get', '/files/keys'], ['patch', '/users/me'], ['delete', '/users/me'],
    ] as const) {
      expect([path, (await call(method, path)).status]).toEqual([path, 403]);
    }
    expect(user()).toEqual(before);
    await call('get', '/files').expect(200);
  });
});

describe('email verification', () => {
  const changeEmail = (token: string, email: string) =>
    request(app).patch('/users/me').set('Authorization', `Bearer ${token}`).send({ email });

  it('does not accept a link sent to the previous address', async () => {
    const { token } = await register();
    const oldLink = user().emailVerificationToken;
    await changeEmail(token, 'new@example.com').expect(200);
    await post('/auth/verify-email', { token: oldLink }).expect(400);
    expect(user().emailVerified).toBe(false);

    await post('/auth/resend-verification', {}, token).expect(200);
    await post('/auth/verify-email', { token: user().emailVerificationToken }).expect(200);
    expect(user().emailVerified).toBe(true);
  });

  it('does not accept it either when the address changes at the same moment', async () => {
    const { token } = await register();
    const { findFirst, findUnique } = prisma.user;
    prisma.user.findFirst = async (args) => {
      const found = await findFirst(args);
      prisma.user.findFirst = findFirst;
      await changeEmail(token, 'second@example.com').expect(200);
      return found;
    };
    await post('/auth/verify-email', { token: user().emailVerificationToken }).expect(400);

    prisma.user.findUnique = async (args) => {
      const found = await findUnique(args);
      prisma.user.findUnique = findUnique;
      await changeEmail(token, 'third@example.com').expect(200);
      return found;
    };
    await post('/auth/resend-verification', {}, token).expect(409);
    expect(user()).toMatchObject({ email: 'third@example.com', emailVerified: false, emailVerificationToken: null });
  });

  it("cannot be read or taken over through another account's address", async () => {
    await register('other@example.com');
    const { token } = await register();
    const { body } = await changeEmail(token, 'other@example.com').expect(409);
    expect(Object.keys(body)).toEqual(['error']);
    expect(prisma.user.rows.map(({ email }) => email)).toEqual(['other@example.com', EMAIL]);
  });

  it('stays when someone saves the address they already have', async () => {
    const { token } = await register();
    user().emailVerified = true;
    const { body } = await changeEmail(token, EMAIL).expect(200);
    expect(body).toEqual({ id: user().id, email: EMAIL, tier: 'PRO', emailVerified: true, twoFactorEnabled: false });
    expect(prisma.auditLog.rows.map(({ action }) => action)).not.toContain('EMAIL_CHANGED');
  });
});

describe('audit log', () => {
  it('records changes to the email address and to agents', async () => {
    const { token } = await register();
    const send = (method: 'patch' | 'delete', path: string, body = {}) =>
      request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
    prisma.auditLog.rows.splice(0);

    await post('/auth/verify-email', { token: user().emailVerificationToken }).expect(200);
    await send('patch', '/users/me', { email: 'new@example.com' }).expect(200);
    const { agentId } = (await post('/agents/register', { name: 'Tax bot' }, token).expect(201)).body;
    await send('delete', `/agents/${agentId}`).expect(200);

    expect(prisma.auditLog.rows.map(({ action, sessionType, userId, resourceId }) => [action, sessionType, userId, resourceId])).toEqual([
      ['EMAIL_VERIFIED', null, user().id, user().id], // the link works without signing in
      ['EMAIL_CHANGED', 'OWNER', user().id, user().id],
      ['AGENT_CREATED', 'OWNER', user().id, agentId],
      ['AGENT_DELETED', 'OWNER', user().id, agentId],
    ]);
  });

  it('shows when an agent deletes an agent', async () => {
    const { token } = await register();
    const { agentId, apiKey } = (await post('/agents/register', { name: 'Tax bot' }, token).expect(201)).body;
    await request(app).delete(`/agents/${agentId}`).set('X-Api-Key', apiKey).expect(200);
    expect(prisma.auditLog.rows.at(-1)).toMatchObject({
      action: 'AGENT_DELETED', userId: user().id, sessionType: 'AGENT', metadata: { byAgentId: agentId },
    });
  });

  it('shows whether the owner or an agent changed a document', async () => {
    const { token } = await register();
    const { apiKey } = (await post('/agents/register', { name: 'Tax bot' }, token).expect(201)).body;
    const file = { filename: 'a', mimeType: 'text/plain', fileSizeBytes: 1, ownerEncryptedKey: 'a', ownerIV: 'a', iv: 'a', authTag: 'a' };
    for (const [sessionType, header] of [['OWNER', { Authorization: `Bearer ${token}` }], ['AGENT', { 'X-Api-Key': apiKey }]] as const) {
      prisma.auditLog.rows.splice(0);
      const { fileId } = (await request(app).post('/files/upload').set(header).send({ ...file, emergencyKeyRef: null }).expect(201)).body;
      await request(app).patch(`/files/${fileId}`).set(header).send({ filename: 'b' }).expect(200);
      await request(app).delete(`/files/${fileId}`).set(header).expect(200);
      expect(prisma.auditLog.rows.map((row) => [row.action, row.sessionType])).toEqual([
        ['FILE_UPLOAD', sessionType], ['FILE_UPDATE', sessionType], ['FILE_DELETE', sessionType],
      ]);
    }
  });
});

describe('emergency access', () => {
  const sealed = () => `${base64(48)}:${base64(12)}`;
  const fileKey = (fileId: string) => ({ fileId, emergencyEncryptedKey: base64(48), emergencyIV: base64(12) });

  it('saves the emergency key and all document keys together', async () => {
    const { token } = await register();
    const [a, b] = [await prisma.file.create({ data: { userId: user().id } }), await prisma.file.create({ data: { userId: user().id, emergencyEncryptedKey: 'old' } })];
    const setup = { keys: newKeys(), emergencyKeyEncrypted: sealed(), fileKeys: [fileKey(a.id)], skippedFileIds: [] as string[] };

    const incomplete = await post('/emergency-access/setup', setup, token).expect(409);
    expect(incomplete.body.error.code).toBe('DOCUMENTS_CHANGED');
    expect(user().emergencyKeyEncrypted).toBeNull();

    await post('/emergency-access/setup', { ...setup, skippedFileIds: [b.id] }, token).expect(200);
    expect(prisma.file.rows.map((f) => f.emergencyEncryptedKey)).toEqual([setup.fileKeys[0].emergencyEncryptedKey, null]);
    expect(locks).toEqual([user().id, user().id]); // One for each request

    await post('/emergency-access/validate', { ownerEmail: EMAIL, loginKey: hex() }).expect(401);
    const opened = await post('/emergency-access/validate', { ownerEmail: EMAIL, loginKey: setup.keys.loginKey }).expect(200);
    expect(opened.body).toMatchObject({ wrappedKey: setup.keys.wrappedKey });
  });

  it('saves nothing if one document fails', async () => {
    const { token } = await register();
    const ids = [];
    for (let i = 0; i < 2; i++) ids.push((await prisma.file.create({ data: { userId: user().id, emergencyEncryptedKey: 'old' } })).id);
    const original = prisma.file.update;
    const update = jest.spyOn(prisma.file, 'update').mockImplementationOnce(original).mockRejectedValueOnce(new Error('disk full'));

    await post('/emergency-access/setup', { keys: newKeys(), emergencyKeyEncrypted: sealed(), fileKeys: ids.map(fileKey), skippedFileIds: [] }, token).expect(500);
    update.mockRestore();
    expect(prisma.file.rows.map((f) => f.emergencyEncryptedKey)).toEqual(['old', 'old']);
    expect(user().emergencyKeyEncrypted).toBeNull();
  });

  it("repairs the owner's copy of a key when asked", async () => {
    const { token } = await register();
    const file = await prisma.file.create({ data: { userId: user().id, ownerEncryptedKey: 'broken', ownerIV: 'broken' } });
    const repaired = { ...fileKey(file.id), ownerEncryptedKey: base64(48), ownerIV: base64(12) };
    await post('/emergency-access/setup', { keys: newKeys(), emergencyKeyEncrypted: sealed(), fileKeys: [repaired], skippedFileIds: [] }, token).expect(200);
    expect(prisma.file.rows[0]).toMatchObject({ ownerEncryptedKey: repaired.ownerEncryptedKey, ownerIV: repaired.ownerIV });
  });

  it('opens the vault with emergency access when the owner has two accounts', async () => {
    const { keys, token } = await register('john.smith@gmail.com');
    const setup = newKeys();
    await post('/emergency-access/setup', { keys: setup, emergencyKeyEncrypted: sealed(), fileKeys: [], skippedFileIds: [] }, token).expect(200);
    user().email = 'john.smith@gmail.com'; // As stored before emails were normalised
    await prisma.user.create({ data: { ...user(), id: 'second', email: 'johnsmith@gmail.com', emergencyKeyEncrypted: null } });
    expect(keys).toBeDefined();
    for (const ownerEmail of ['john.smith@gmail.com', 'John.Smith@Gmail.com']) {
      await post('/emergency-access/validate', { ownerEmail, loginKey: setup.loginKey }).expect(200);
    }
  });

  it("cannot touch another account's documents", async () => {
    const { token } = await register();
    const other = await prisma.file.create({ data: { userId: 'someone-else', emergencyEncryptedKey: 'theirs' } });
    await post('/emergency-access/setup', { keys: newKeys(), emergencyKeyEncrypted: sealed(), fileKeys: [fileKey(other.id)], skippedFileIds: [] }, token).expect(409);
    await post('/emergency-access/setup', { keys: newKeys(), emergencyKeyEncrypted: sealed(), fileKeys: [], skippedFileIds: [other.id] }, token).expect(409);
    expect(other.emergencyEncryptedKey).toBe('theirs');
  });

  it('refuses a page that still sends the phrase', async () => {
    const { token } = await register();
    const res = await post('/emergency-access/setup', { emergencyPhrase: PHRASE }, token).expect(400);
    expect(res.body.error.code).toBe('PAGE_OUT_OF_DATE');
  });

  it('keeps an old phrase working until the owner sets it again', async () => {
    const salt = crypto.randomBytes(16);
    const verifier = ['scrypt', 16384, 8, 1, salt.toString('hex'), crypto.scryptSync(PHRASE, salt, 32).toString('hex')].join('$');
    const { token } = await register();
    Object.assign(user(), { emergencyPhraseHash: verifier, emergencyKeyEncrypted: sealed(), emergencyKeySalt: hex() });

    expect((await post('/emergency-access/prelogin', { ownerEmail: EMAIL })).body).toEqual({ authVersion: 1 });
    await post('/emergency-access/validate', { ownerEmail: EMAIL, emergencyPhrase: 'wrong' }).expect(401);
    const old = await post('/emergency-access/validate', { ownerEmail: EMAIL, emergencyPhrase: PHRASE }).expect(200);
    expect(old.body.emergencyKeySalt).toBe(user().emergencyKeySalt);

    const keys = newKeys();
    await post('/emergency-access/setup', { keys, emergencyKeyEncrypted: sealed(), fileKeys: [], skippedFileIds: [] }, token).expect(200);
    expect(user().emergencyPhraseHash).toBeNull();
    expect((await post('/emergency-access/prelogin', { ownerEmail: EMAIL })).body).toEqual({ authVersion: 2, loginSalt: keys.loginSalt, kdfIterations: 600_000 });
    await post('/emergency-access/validate', { ownerEmail: EMAIL, emergencyPhrase: PHRASE }).expect(400);
    await request(app).get('/files').set('Authorization', `Bearer ${old.body.accessToken}`).expect(401);
  });

  it('answers the same for unknown owners and owners without emergency access', async () => {
    await register();
    for (const ownerEmail of [EMAIL, 'nobody@example.com']) {
      expect((await post('/emergency-access/prelogin', { ownerEmail })).body).toMatchObject({ authVersion: 2 });
      await post('/emergency-access/validate', { ownerEmail, loginKey: hex() }).expect(401);
      await post('/emergency-access/validate', { ownerEmail, emergencyPhrase: PHRASE }).expect(401);
    }
  });
});

describe('upload', () => {
  const file = { filename: 'a', mimeType: 'text/plain', fileSizeBytes: 1, ownerEncryptedKey: 'a', ownerIV: 'a', iv: 'a', authTag: 'a' };

  it('refuses a tab that does not have the current emergency key', async () => {
    const { token } = await register();
    await post('/files/upload', { ...file, emergencyKeyRef: null }, token).expect(201);
    expect(locks).toEqual([user().id]);
    user().emergencyKeyEncrypted = 'current';
    for (const emergencyKeyRef of [null, 'previous']) {
      expect((await post('/files/upload', { ...file, emergencyKeyRef }, token).expect(409)).body.error.code).toBe('KEYS_CHANGED');
    }
    await post('/files/upload', { ...file, emergencyKeyRef: 'current' }, token).expect(201);
  });

  it('refuses pages from before version 2 when only emergency access was upgraded', async () => {
    await legacyUser({ emergencyKeyEncrypted: 'key', emergencyLoginKeyHash: 'hash' });
    const token = await signIn({ password: PASSWORD });
    const { id } = await prisma.file.create({ data: { userId: user().id } });
    expect((await post('/files/upload', file, token).expect(400)).body.error.code).toBe('PAGE_OUT_OF_DATE');
    const patch = await request(app).patch(`/files/${id}/emergency-key`).set('Authorization', `Bearer ${token}`)
      .send({ emergencyEncryptedKey: 'old', emergencyIV: 'old' }).expect(400);
    expect(patch.body.error.code).toBe('PAGE_OUT_OF_DATE');
    expect(prisma.file.rows[0].emergencyEncryptedKey).toBeNull();
  });

  it('refuses pages from before version 2, but only for upgraded accounts', async () => {
    await legacyUser();
    await post('/files/upload', file, await signIn({ password: PASSWORD })).expect(201);
    user().authVersion = 2;
    user().loginKeyHash = await bcrypt.hash('a'.repeat(64), 4);
    const res = await post('/files/upload', file, await signIn({ loginKey: 'a'.repeat(64) })).expect(400);
    expect(res.body.error.code).toBe('PAGE_OUT_OF_DATE');
  });
});
