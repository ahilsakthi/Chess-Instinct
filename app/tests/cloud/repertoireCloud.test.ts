import { expect, it } from 'vitest';
import { GoogleCloudService } from '../../src/services/googleCloud';
import { createRealServices } from '../../src/integration/realServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import type { UciEngine } from '../../src/shared/types';
import { cloudFixture, GoogleServer } from './helpers';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from '../training/helpers';
import { MemorySecretStore, firstLegal } from '../data/helpers';

it('rejects a stale account before executing or enqueuing its edit', async () => {
  const fixture = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...fixture, buildNumber: 'test' });
    await expect(cloud.saveLocalEdit('another-account', async () => {
      throw new Error('The edit ran under the wrong account');
    })).rejects.toThrow(/account changed/i);
    expect(await fixture.db.all('SELECT * FROM cloud_outbox')).toEqual([]);
    expect(fixture.server.calls).toEqual([]);
  } finally { await fixture.db.close(); }
});

it('rolls back both the local edit and its outbox entry on failure', async () => {
  const fixture = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...fixture, buildNumber: 'test' });
    const player = (await fixture.accounts.current())!;
    const before = await fixture.db.get('SELECT display_name FROM player_profile WHERE id = 1');
    await expect(cloud.saveLocalEdit(player.playerId, async (tx) => {
      await tx.run("UPDATE player_profile SET display_name = 'Changed' WHERE id = 1");
      throw new Error('This edit failed');
    })).rejects.toThrow(/edit failed/i);
    expect(await fixture.db.get('SELECT display_name FROM player_profile WHERE id = 1')).toEqual(before);
    expect(await fixture.db.all('SELECT * FROM cloud_outbox')).toEqual([]);
  } finally { await fixture.db.close(); }
});

it('authenticates live editor writes and queues each durable edit for Google while its connection fails', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('repertoire-cloud'), server = new GoogleServer();
  const engine: UciEngine = { impl: 'STOCKFISH_WASM', async init() {}, async setOption() {}, async newGame() {}, async stop() {}, async quit() {},
    async analyse(fen, limits) { return { fen, depth: limits.depth ?? 4, engine: 'STOCKFISH_WASM', engineVersion: 'editor-test',
      lines: [{ cp: 0, mate: null, depth: limits.depth ?? 4, multipv: 1, moves: [firstLegal(fen)] }] }; } };
  let googleUnavailable = false;
  let failedRequests = 0;
  const handle = await createRealServices({ db, time, ids, engine: new EngineBridge({ wasm: async () => engine }), secrets: new MemorySecretStore(),
    http: { async request() { throw new Error('No Lichess network in this test'); } }, connectivity: { async isOnline() { return true; } },
    openBytes: (bytes) => openSqlJsDb(bytes), createTempDb: (bytes) => openSqlJsDb(bytes),
    googleAuth: { async signIn() { return { subject: 'test-editor', name: 'Player' }; }, async restore() { return null; }, async signOut() {},
      request: (request) => { if (googleUnavailable) { failedRequests++; throw new Error('Google connection failed'); } return server.request(request); } },
    analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false, seedContent: async () => undefined,
    timers: { setInterval: () => 0, clearInterval: () => undefined } });
  try {
    const api = handle.services.training.repertoire;
    await expect(api.addMove!('missing', { parentId: null, uci: 'e2e4' })).rejects.toThrow(/sign in/i);
    await handle.services.account!.signIn();
    await handle.idle();
    expect(await db.all('SELECT * FROM cloud_outbox')).toEqual([]);
    const rep = await handle.core.training.repertoire.create({ name: 'White', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    googleUnavailable = true;
    const node = await api.addMove!(rep, { parentId: null, uci: 'e2e4' });
    await api.saveNote!(rep, node.id, 'Watch the centre.');
    await api.saveTrap!(rep, node.id, ['Keep the king safe.']);
    await expect(api.addMove!(rep, { parentId: node.id, uci: 'e7e3' })).rejects.toThrow(/illegal/i);
    await api.pruneLeaf!(rep, node.id);
    expect(await api.tree!(rep)).toEqual([]);
    expect(await db.all('SELECT operation_key, revision FROM cloud_outbox')).toEqual([{ operation_key: 'save', revision: 4 }]);
    expect(failedRequests).toBe(0);
    await handle.idle();
    expect(failedRequests).toBe(1);
  } finally {
    await handle.idle();
    handle.dispose();
    await db.close();
  }
});
