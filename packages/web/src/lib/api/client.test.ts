/** @jest-environment node */
import { api, ConnectionError, setAccessToken, setExpectedUser, setOnAuthExpired } from './client';

const token = (userId: string) => `x.${Buffer.from(JSON.stringify({ userId })).toString('base64url')}.x`;
const json = (status: number, body: object) => new Response(JSON.stringify(body), { status });

const fetchMock = jest.fn();
const expired = jest.fn();
beforeEach(() => {
  fetchMock.mockReset();
  expired.mockReset();
  global.fetch = fetchMock;
  setOnAuthExpired(expired);
  setAccessToken(token('ivan'));
  setExpectedUser('ivan');
});

it('refreshes an expired session and tries again', async () => {
  fetchMock
    .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED' } }))
    .mockResolvedValueOnce(json(200, { accessToken: token('ivan') }))
    .mockResolvedValueOnce(json(200, { ok: true }));
  await expect(api.get('/files')).resolves.toEqual({ ok: true });
});

it("never goes on with someone else's session", async () => {
  fetchMock
    .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED' } }))
    .mockResolvedValueOnce(json(200, { accessToken: token('judy') }));
  await expect(api.post('/emergency-access/setup', {})).rejects.toMatchObject({ status: 401 });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(expired).toHaveBeenCalled();
});

it('does not refresh or sign out for a wrong password', async () => {
  fetchMock.mockResolvedValueOnce(json(401, { error: { code: 'INVALID_CREDENTIALS' } }));
  await expect(api.post('/auth/login', {})).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(expired).not.toHaveBeenCalled();
});

it('says so when the answer never arrived', async () => {
  fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(api.post('/auth/password/change', {})).rejects.toThrow(ConnectionError);
});
