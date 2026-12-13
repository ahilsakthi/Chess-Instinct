import { openSqlJsDb } from '../../src/data/sqljsDb';
import { EngineBridge } from '../../src/engine/engineBridge';
import { createRealServices, type RealServicesHandle } from '../../src/integration/realServices';
import { createAppUpdater } from '../../src/platform/appUpdate';
import type { GoogleAuth, UciEngine } from '../../src/shared/types';
import { GoogleServer } from '../cloud/helpers';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import { freshDb } from '../shared/testDb';

const VERSION_KEY = 'required_update_version';
const GAME = { mode: 'SPARRING', engineProfile: 'LADDER_MASTER', playerColor: 'WHITE',
  timeControl: { initialSec: 900, incrementSec: 10 } } as const;

async function fixture() {
  const db = await freshDb();
  const secrets = new MemorySecretStore();
  const policy = new MemorySecretStore();
  const server = new GoogleServer();
  const time = new FakeTime();
  const state = { latestTag: "v1.1.0", latestStatus: 200, installed: 1_000_000 };
  const account = { subject: 'update-test-account', name: 'Player' };
  let identity: typeof account | null = null;
  let sessions = 0;
  const auth: GoogleAuth = {
    async restore() { return identity; },
    async signIn() { identity = account; return account; },
    async signOut() { identity = null; },
    request: (request) => server.request(request),
  };
  const engine: UciEngine = {
    impl: 'STOCKFISH_WASM', async init() {}, async setOption() {}, async newGame() {}, async stop() {}, async quit() {},
    async analyse() { throw new Error('No engine needed for this test'); },
  };
  const tag = 'v1.1.0';
  const apk = `chessboom-${tag}-arm64-v8a.apk`;
  const releaseRoot = `https://github.com/ahilsakthi/Chess-Instinct/releases/download/${tag}`;
  const boot = () => createRealServices({
    db, secrets, updatePolicyStore: policy, time, ids: seqIds(`update-${++sessions}`),
    engine: new EngineBridge({ wasm: async () => engine }),
    http: { async request(request) {
      if (request.url.endsWith('/releases/latest')) return {
        status: state.latestStatus, headers: {}, body: JSON.stringify({ tag_name: state.latestTag, assets: [
          { name: apk, size: 1200, browser_download_url: `${releaseRoot}/${apk}` },
          { name: 'SHA256SUMS.txt', size: 100, browser_download_url: `${releaseRoot}/SHA256SUMS.txt` },
        ] }),
      };
      if (request.url.endsWith('/SHA256SUMS.txt')) return { status: 200, headers: {}, body: `${'a'.repeat(64)}  ${apk}\n` };
      return { status: 503, headers: {}, body: '' };
    } },
    updater: createAppUpdater({ async getInstalledVersion() { return { versionCode: state.installed, versionName: 'v1.0.0' }; } } as never, () => true),
    openBytes: (bytes) => openSqlJsDb(bytes), createTempDb: (bytes) => openSqlJsDb(bytes), googleAuth: auth,
    seedContent: async () => undefined, seedDefaultSets: false, analyseOnStart: false, maintenanceOnStart: false,
    connectivity: { async isOnline() { return true; } }, timers: { setInterval: () => 0, clearInterval: () => undefined },
  });
  return { db, secrets, policy, state, boot };
}

it('starts independent local policy reads before account restoration finishes and still enforces the saved floor', async () => {
  const f = await fixture();
  f.state.latestStatus = 503;
  await f.policy.set(VERSION_KEY, '1002000');
  const get = f.policy.get.bind(f.policy);
  let reading = false;
  f.policy.get = async key => { if (key === VERSION_KEY) reading = true; return get(key); };
  const boot = f.boot();
  const overlapped = reading;
  const handle = await boot;
  try {
    expect(overlapped).toBe(true);
    await handle.services.account!.signIn();
    await expect(handle.services.gameService.createGame(GAME)).rejects.toThrow(/Update Chess Boy/);
    expect(await f.db.get('SELECT COUNT(*) count FROM games')).toEqual({ count: 0 });
  } finally {
    await handle.idle(); handle.dispose(); await f.db.close();
  }
});

it('keeps updates mandatory after failed Preferences persistence, sign-out and reopening without a release response', async () => {
  const f = await fixture();
  f.policy.set = async () => { throw new Error('Native Preferences write failed'); };
  let handle: RealServicesHandle | undefined;
  try {
    handle = await f.boot();
    await handle.services.account!.signIn();
    await expect(handle.services.gameService.createGame(GAME)).rejects.toThrow(/Update Chess Boy/);
    await handle.services.account!.signOut();
    await expect(handle.services.gameService.createGame(GAME)).rejects.toThrow(/Sign in to play/);
    await handle.idle();
    handle.dispose();

    f.state.latestStatus = 503;
    handle = await f.boot();
    await handle.services.account!.signIn();
    await expect(handle.services.gameService.createGame(GAME)).rejects.toThrow(/Update Chess Boy/);
    expect(await f.db.get('SELECT COUNT(*) count FROM games')).toEqual({ count: 0 });

    f.state.installed = 1_001_000;
    expect(await handle.services.appUpdate!.check()).toMatchObject({ gate: 'NONE', policyResolved: true });
    expect(await f.secrets.get(VERSION_KEY)).toBeNull();
    await expect(handle.services.gameService.createGame(GAME)).resolves.toMatchObject({ status: 'ACTIVE' });
  } finally {
    await handle?.idle(); handle?.dispose(); await f.db.close();
  }
});

it('uses the highest persisted mandatory version when Preferences and secure storage disagree', async () => {
  const f = await fixture();
  f.state.latestStatus = 503;
  f.state.installed = 1_001_000;
  await f.policy.set(VERSION_KEY, '1001000');
  await f.secrets.set(VERSION_KEY, '1002000');
  let handle: RealServicesHandle | undefined;
  try {
    handle = await f.boot();
    await handle.services.account!.signIn();
    expect(await handle.services.appUpdate!.check()).toMatchObject({ gate: 'BLOCK' });
    await expect(handle.services.gameService.createGame(GAME)).rejects.toThrow(/Update Chess Boy/);
  } finally {
    await handle?.idle(); handle?.dispose(); await f.db.close();
  }
});

it.each(['v1.0.0', 'invalid'])('rechecks a saved gate on restart against %s', async (latestTag) => {
  const f = await fixture();
  await f.policy.set(VERSION_KEY, '1001000');
  f.state.latestTag = latestTag;
  const handle = await f.boot();
  try {
    const status = await handle.services.appUpdate!.check();
    expect(status.gate).toBe(latestTag === 'invalid' ? 'BLOCK' : 'NONE');
    expect(await f.policy.get(VERSION_KEY)).toBe(latestTag === 'invalid' ? '1001000' : null);
  } finally { await handle.idle(); handle.dispose(); await f.db.close(); }
});
