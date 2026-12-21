import { freshDb } from '../shared/testDb';
import { AccountService, ActiveAccountGameError, CLOUD_CONTROL_TABLES, stablePlayerId } from '../../src/services/accountService';
import { listTables } from '../../src/services/backup';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { GameService } from '../../src/services/gameService';
import { FakeEngine, fakeDrawRules, FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import type { Db } from '../../src/shared/platform';

async function fixture(seedLocalCatalog?: (tx: Db) => Promise<void>) {
  const db = await freshDb();
  const identity = { subject: 'catalog-test', name: 'New player' };
  const service = new AccountService({
    db, seedLocalCatalog, time: new FakeTime(), ids: seqIds('archive'), secrets: new MemorySecretStore(),
    createTempDb: bytes => openSqlJsDb(bytes),
    auth: { async signIn() { return identity; }, async restore() { return identity; },
      async signOut() {}, async request() { throw new Error('Unexpected network request'); } },
  });
  await db.run("INSERT INTO player_profile(id,display_name,calibrated_rating) VALUES(1,'♙ பழைய',1812)");
  await db.run("INSERT INTO rating_history(id,source,rating) VALUES('first','APP_CALIBRATED',1800),('last','APP_CALIBRATED',1812)");
  for (const id of ['♟️', 'second']) {
    await db.run(`INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes,opening_tags,game_url)
      VALUES(?,?,'["e2e4", "e7e5"]',1234,88,71,35,?,?,?)`,
      [id, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', JSON.stringify(['fork','அரசன்']), JSON.stringify(['King "A"']), id === 'second' ? 'https://lichess.org/abcdefgh' : null]);
    await db.run("INSERT INTO puzzle_themes VALUES(?,'fork'),(?,'அரசன்')", [id,id]);
    await db.run('INSERT INTO puzzle_openings VALUES(?,?)', [id,'King "A"']);
  }
  const expectedPlayerId = await stablePlayerId(identity.subject);
  return { db, service, start: () => service.signIn({ adoptLocalData: false, expectedPlayerId }) };
}

async function rows(db: Db) {
  const tables: Record<string, unknown[]> = {};
  for (const name of await listTables(db)) tables[name] = await db.all(`SELECT * FROM "${name}"`);
  return tables;
}

it('archives every progress table and restores Unicode, nulls, puzzle links and both ratings without mixing players', async () => {
  const { db, service, start } = await fixture();
  try {
    const before = await rows(db);
    for (const name of CLOUD_CONTROL_TABLES) delete before[name];
    const player = await start();
    const archive = await db.get<{ payload: string }>('SELECT payload FROM cloud_snapshots WHERE player_id=?', ['legacy-' + player.playerId]);
    expect(JSON.parse(archive!.payload)).toMatchObject({ rating: 1812 });
    expect(JSON.parse(archive!.payload).tables).toEqual(before);
    const clean = await service.capture();
    expect(clean.tables.player_profile).toMatchObject([{ display_name: 'New player', calibrated_rating: null }]);
    expect(clean.tables.rating_history).toEqual([]);
    expect(clean.rating).toBe(1608);
    const file = await service.legacyBackup();
    expect(await db.all('SELECT * FROM rating_history')).toEqual([]);
    await service.restoreManualBackup(file);
    const recovered = await rows(db);
    for (const name of ['rating_history','player_profile','puzzles','puzzle_openings','puzzle_themes']) expect(recovered[name]).toEqual(before[name]);
    expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(await service.current()).toMatchObject({ playerId: player.playerId });
  } finally { await db.close(); }
});

it('rolls back the archive, account and progress wipe if seeding fails after the new profile is created', async () => {
  const { db, start } = await fixture(async tx => {
    expect(await tx.all('SELECT * FROM rating_history')).toEqual([]);
    expect(await tx.get('SELECT display_name FROM player_profile')).toEqual({ display_name: 'New player' });
    throw new Error('catalog failure');
  });
  try {
    const before = await rows(db);
    await expect(start()).rejects.toThrow('catalog failure');
    expect(await rows(db)).toEqual(before);
  } finally { await db.close(); }
});

it('uses the first pull exactly once when the blank profile remains untouched', async () => {
  const { db, service, start } = await fixture();
  const remote = await fixture();
  try {
    await remote.start();
    await remote.db.run('UPDATE player_profile SET calibrated_rating=1950');
    const incoming = await remote.service.capture();
    await start();
    await service.withAccount(async session => {
      const apply = await session.initialPull!();
      expect(apply).toBeDefined();
      await apply!(incoming);
      expect(await session.initialPull!()).toBeUndefined();
      expect((await session.capture()).rating).toBe(1950);
    });
    expect(await service.hasLegacyGames()).toBe(true);
  } finally { await remote.db.close(); await db.close(); }
});

it('refuses an initial pull if a player writes progress while Drive is downloading', async () => {
  const { db, service, start } = await fixture();
  const remote = await fixture();
  try {
    await remote.start();
    const incoming = await remote.service.capture();
    await start();
    await service.withAccount(async session => {
      const apply = await session.initialPull!();
      expect(apply).toBeDefined();
      await db.run("INSERT INTO rating_history(id,source,rating) VALUES('late','APP_CALIBRATED',2010)");
      await expect(apply!(incoming)).rejects.toMatchObject({ code: 'LOCAL_PROGRESS_CHANGED' });
    });
    expect(await db.get("SELECT rating FROM rating_history WHERE id='late'")).toEqual({ rating: 2010 });
    expect(await service.hasLegacyGames()).toBe(true);
  } finally { await remote.db.close(); await db.close(); }
});

it('falls back to the regular comparison if the profile changed before sync', async () => {
  const { db, service, start } = await fixture();
  try {
    await start();
    await db.run('UPDATE player_profile SET calibrated_rating=1711');
    await service.withAccount(async session => {
      expect(await session.initialPull!()).toBeUndefined();
      expect((await session.capture()).rating).toBe(1711);
    });
  } finally { await db.close(); }
});

it('keeps all data intact when an active game prevents separation', async () => {
  const { db, start } = await fixture();
  try {
    const games = new GameService({ db, time: new FakeTime(), ids: seqIds('game'), engine: new FakeEngine(), drawRules: fakeDrawRules() });
    await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
    const before = await rows(db);
    await expect(start()).rejects.toBeInstanceOf(ActiveAccountGameError);
    expect(await rows(db)).toEqual(before);
  } finally { await db.close(); }
});
