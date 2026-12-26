import { createGoogleAuth, allowedGoogleRequest } from '../../src/platform/googleAuth';
import type { GoogleAuthorizedRequest } from '../../src/shared/types';

it('allows only the Drive-file API paths before native authorization', () => {
  const allowed = ['https://www.googleapis.com/drive/v3/files?q=x', 'https://www.googleapis.com/upload/drive/v3/files/id?uploadType=media'];
  for (const url of allowed) expect(allowedGoogleRequest({ method: 'GET', url })).toBe(true);
  for (const url of ['https://sheets.googleapis.com/v4/spreadsheets/id:batchUpdate', 'http://www.googleapis.com/drive/v3/files', 'https://www.googleapis.com.evil/drive/v3/files', 'https://www.googleapis.com@evil/drive/v3/files', 'https://www.googleapis.com:444/drive/v3/files', 'https://www.googleapis.com/gmail/v1/users/me', 'https://www.googleapis.com/drive/v3/files/../permissions', 'https://sheets.googleapis.com/v4/spreadsheets/id%2f..%2fsecrets']) expect(allowedGoogleRequest({ method: 'GET', url })).toBe(false);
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

it('bounds both bridge directions and always releases staged data', async () => {
  const parts: string[] = [];
  const closed: string[] = [];
  const body = 'a'.repeat(65535) + '🧩' + 'b'.repeat(80000);
  const plugin = {
    async signIn() { return { subject: 'stable', name: 'Player' }; },
    async restore() { return { account: null }; }, async signOut() {},
    async beginTransfer() { return { id: 'single' }; },
    async appendTransfer(p: { index: number; chunk: string }) {
      expect(p.index).toBe(parts.length);
      expect(p.chunk.length).toBeLessThanOrEqual(65536);
      expect(decodeURIComponent(encodeURIComponent(p.chunk))).toBe(p.chunk);
      parts.push(p.chunk);
    },
    async request(r: GoogleAuthorizedRequest & { transferId?: string }) {
      expect(r.body).toBeUndefined();
      expect(r.transferId).toBe('single');
      return { status: 200, headers: {}, body: '', responseBytes: new TextEncoder().encode(body).length };
    },
    async readTransfer(p: { index: number }) { return { chunk: parts[p.index]!, done: p.index === parts.length - 1 }; },
    async closeTransfer(p: { id: string }) { closed.push(p.id); },
  };
  const req = { method: 'PATCH' as const, url: 'https://www.googleapis.com/upload/drive/v3/files/id?uploadType=media', body };
  const auth = createGoogleAuth(plugin);
  expect((await auth.request(req)).body).toEqual(body);
  expect(parts.length).toBe(3);
  plugin.readTransfer = async () => ({ chunk: '', done: true });
  await expect(auth.request({method:'GET',url:'https://www.googleapis.com/drive/v3/files/id?alt=media',headers:{'If-None-Match':'v1'}})).rejects.toThrow(/incomplete/i);
  plugin.appendTransfer = async () => { throw new Error('staging failed'); };
  await expect(auth.request(req)).rejects.toThrow('staging failed');
  expect(closed).toEqual(['single', 'single', 'single']);
});

it('reads small Drive replies in one call and releases streamed replies even on malformed data', async () => {
  const calls: string[] = [];
  let reply: { body: string; responseBytes: number; transferId?: string } = {body:'♟',responseBytes:3};
  const auth = createGoogleAuth({
    async signIn() { return { subject:'player', name:'player' }; }, async restore() { return {account:null}; }, async signOut() {},
    async beginTransfer() { throw new Error('unexpected setup'); }, async appendTransfer() { throw new Error('unexpected upload'); },
    async request(req) { expect(req.download).toBe(true); calls.push('request'); return { status:200, headers:{}, ...reply }; },
    async readTransfer({id}) { calls.push(id); return {chunk:'abc',done:true}; },
    async closeTransfer({id}) { calls.push('close '+id); }
  });
  const get = () => auth.request({method:'GET',url:'https://www.googleapis.com/drive/v3/files?q=x'});
  expect((await get()).body).toBe('♟');
  expect(calls).toEqual(['request']);
  reply={body:'',responseBytes:3,transferId:'test'};
  expect((await get()).body).toBe('abc');
  expect(calls.slice(-3)).toEqual(['request','test','close test']);
  reply={body:'',responseBytes:4,transferId:'bad'};
  await expect(get()).rejects.toThrow(/incomplete/i);
  expect(calls.at(-1)).toBe('close bad');
  reply={body:'♟',responseBytes:1};
  await expect(get()).rejects.toThrow(/incomplete/i);
  reply={body:'x'.repeat(65537),responseBytes:65537};
  await expect(get()).rejects.toThrow(/incomplete/i);
});
