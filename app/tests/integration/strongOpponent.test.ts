import { expect, it } from 'vitest';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { EngineBridge } from '../../src/engine/engineBridge';
import { createRealServices } from '../../src/integration/realServices';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import { freshDb } from '../shared/testDb';

it.each([
  ['sage', 1600, 'LADDER_SPARRING_HUMANLIKE'],
  ['elo3190', 3190, 'LADDER_CLUB_PLUS'],
  ['max', null, 'LADDER_HARD_APEX'],
] as const)('persists the chosen strength for %s at lesson one', async (casualBotId, cap, profile) => {
  const db = await freshDb();
  const handle = await createRealServices({
    db, time: new FakeTime(), ids: seqIds('strength'), secrets: new MemorySecretStore(),
    engine: new EngineBridge({ wasm: async () => { throw new Error('White has not moved'); } }),
    http: { async request() { throw new Error('No external requests'); } },
    connectivity: { async isOnline() { return true; } }, openBytes: openSqlJsDb,
    beginnerFeatures: true, analyseOnStart: false, maintenanceOnStart: false,
    seedContent: async () => undefined, seedDefaultSets: false,
    timers: { setInterval: () => 0, clearInterval: () => undefined },
  });
  try {
    const game = await handle.services.gameService.createGame({
      casualBotId, mode: 'COACHING', engineProfile: 'LADDER_MASTER', engineStrengthCap: 800,
      playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 },
    });
    expect(await db.get('SELECT engine_profile, engine_strength_cap FROM games WHERE id=?', [game.id]))
      .toEqual({ engine_profile: profile, engine_strength_cap: cap });
    expect(await db.get('SELECT bot_id FROM casual_play WHERE game_id=?', [game.id])).toEqual({ bot_id: casualBotId });
  } finally {
    handle.dispose();
    await db.close();
  }
});
