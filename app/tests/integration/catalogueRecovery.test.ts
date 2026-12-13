import { expect, it, vi } from 'vitest';
import { createRealServices, type RealServicesDeps } from '../../src/integration/realServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { FakeEngine, fakeDrawRules, MemorySecretStore, seqIds } from '../data/helpers';
import { GameService } from '../../src/services/gameService';
import { freshDb } from '../shared/testDb';
import { cloudFixture } from '../cloud/helpers';

it.each(['local', 'bot'])('keeps %s game recovery available when the catalogue cannot load', async kind => {
  const { db, time } = await cloudFixture();
  try {
    if (kind === 'local') {
      const games = new GameService({ db, time, ids: seqIds('live'), engine: new FakeEngine(time), drawRules: fakeDrawRules() });
      await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE',
        timeControl: { initialSec: 600, incrementSec: 0 } });
    } else {
      await db.run("INSERT INTO audit_log (id,event,detail,created_at) VALUES (?, 'LICHESS_BOT_GAME', ?, ?)",
        ['botgame-1', JSON.stringify({ lichessGameId: 'example1', startedAtMs: time.nowMs() }), time.nowIso()]);
    }
    vi.doMock('../../src/generated/content.json', () => { throw new Error('module unavailable'); });
    const handle = await createRealServices({
      db, time, engine: new EngineBridge({ wasm: async () => { throw new Error('unexpected engine'); } }),
      secrets: new MemorySecretStore(), http: { async request() { throw new Error('unexpected HTTP'); } },
      connectivity: { isOnline: async () => false }, openBytes: openSqlJsDb,
      analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false,
    });
    try {
      if (kind === 'local') expect((await handle.services.gameService.getActiveGame())?.status).toBe('ACTIVE');
      else expect((await handle.services.lichess.liveGameLock()).locked).toBe(true);
      expect(await handle.services.trainingRecovery?.gameActive()).toBe(true);
      expect(handle.services.trainingRecovery?.message).toContain('Training could not load');
    } finally { handle.dispose(); }
  } finally {
    vi.doUnmock('../../src/generated/content.json');
    await db.close();
  }
});

it('reports a missing catalogue at startup and seeds the same database once the module is available', async () => {
  const db = await freshDb();
  const deps: RealServicesDeps = {
    db, engine: new EngineBridge({ wasm: async () => { throw new Error('unexpected engine'); } }),
    secrets: new MemorySecretStore(), http: { async request() { throw new Error('unexpected HTTP'); } },
    connectivity: { isOnline: async () => false }, openBytes: openSqlJsDb,
    analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false,
  };
  try {
    vi.doMock('../../src/generated/content.json', () => { throw new Error('module unavailable'); });
    await expect(createRealServices(deps)).rejects.toThrow('Training could not load. Close Chess Boy and open it again. Your games are safe.');
    vi.doUnmock('../../src/generated/content.json');
    const recovered = await createRealServices(deps);
    try {
      expect(await db.get('SELECT 1 AS loaded FROM content_items WHERE published = 1 LIMIT 1')).toEqual({ loaded: 1 });
    } finally { recovered.dispose(); }
    const optional = await createRealServices({ ...deps, seedContent: async () => { throw new Error('optional seed failed'); } });
    optional.dispose();
  } finally {
    vi.doUnmock('../../src/generated/content.json');
    await db.close();
  }
});
