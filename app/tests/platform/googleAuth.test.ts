import { createGoogleAuth, allowedGoogleRequest } from '../../src/platform/googleAuth';
import type { GoogleAuthorizedRequest } from '../../src/shared/types';

it('allows only the Drive-file and Sheets API paths before native authorization', () => {
  const allowed = ['https://www.googleapis.com/drive/v3/files?q=x', 'https://www.googleapis.com/upload/drive/v3/files/id?uploadType=media', 'https://sheets.googleapis.com/v4/spreadsheets/id:batchUpdate'];
  for (const url of allowed) expect(allowedGoogleRequest({ method: 'GET', url })).toBe(true);
  for (const url of ['http://www.googleapis.com/drive/v3/files', 'https://www.googleapis.com.evil/drive/v3/files', 'https://www.googleapis.com@evil/drive/v3/files', 'https://www.googleapis.com:444/drive/v3/files', 'https://www.googleapis.com/gmail/v1/users/me', 'https://www.googleapis.com/drive/v3/files/../permissions', 'https://sheets.googleapis.com/v4/spreadsheets/id%2f..%2fsecrets']) expect(allowedGoogleRequest({ method: 'GET', url })).toBe(false);
  expect(allowedGoogleRequest({ method: 'GET', url: allowed[0]!, headers: { Authorization: 'Bearer no' } })).toBe(false);
});

it('passes authorized requests to native without ever asking JS for a token', async () => {
  const requests: GoogleAuthorizedRequest[] = [];
  const native = {
    async signIn() { return { subject: 'stable', name: 'Player', email: 'p@example.test', accessToken: 'must-not-escape' }; },
    async restore() { return { account: { subject: 'stable', name: 'Player' } }; },
    async signOut() {},
    async request(req: GoogleAuthorizedRequest) { requests.push(req); return { status: 200, headers: { etag: 'v1' }, body: '{}' }; },
  };
  const auth = createGoogleAuth(native);
  expect(await auth.signIn()).toEqual({ subject: 'stable', name: 'Player', email: 'p@example.test' });
  expect(await auth.restore()).toEqual({ subject: 'stable', name: 'Player' });
  await expect(auth.request({ method: 'PATCH', url: 'https://www.googleapis.com/upload/drive/v3/files/id?uploadType=media', headers: { 'If-Match': 'v1' }, body: '{}' })).resolves.toMatchObject({ status: 200 });
  expect(requests[0]!.headers).not.toHaveProperty('Authorization');
  await expect(auth.request({ method: 'GET', url: 'https://evil.example/' })).rejects.toThrow(/not allowed/i);
  expect(requests).toHaveLength(1);
});

it('stays signed out when the native Google plugin is absent', async () => {
  const auth = createGoogleAuth(null);
  expect(await auth.restore()).toBeNull();
  await expect(auth.signIn()).rejects.toThrow(/not available/i);
  await expect(auth.request({ method: 'GET', url: 'https://www.googleapis.com/drive/v3/files' })).rejects.toThrow(/not available/i);
});

it('receives only a bounded native crash category and no exception message or stack', async () => {
  const auth = createGoogleAuth({
    async signIn() { return { subject: 's', name: 'N' }; }, async restore() { return { account: null }; }, async signOut() {},
    async request() { return { status: 200, headers: {}, body: '' }; },
    async consumeCrash() { return { crash: { id: 'native-1', time: '2026-12-10T12:00:00Z', build: '17', message: 'Native process stopped (memory)', stack: 'SECRET', token: 'SECRET' } }; },
  });
  expect(await auth.consumeCrash!()).toEqual({ id: 'native-1', time: '2026-12-10T12:00:00Z', build: '17', screen: 'Android', action: 'previous-process-crash', message: 'Native process stopped (memory)' });
  expect(await createGoogleAuth(null).consumeCrash!()).toBeNull();
});
