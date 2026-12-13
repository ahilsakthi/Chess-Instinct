import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import v1 from '../../src/data/migrations/001_initial.sql?raw';
import v2 from '../../src/data/migrations/002_zero_takeback_guards.sql?raw';
import v3 from '../../src/data/migrations/003_bridge_cap_end.sql?raw';
import v4 from '../../src/data/migrations/004_replace_guards.sql?raw';
import v5 from '../../src/data/migrations/005_woodpecker_set_delete_guard.sql?raw';
import v6 from '../../src/data/migrations/006_insert_guards_no_pragma.sql?raw';
import v8 from '../../src/data/migrations/008_casual_play.sql?raw';
import { migrate, SCHEMA_VERSION } from '../../src/data/migrate';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { AccountService, LegacyAccountChoiceError, stablePlayerId } from '../../src/services/accountService';
import type { Db } from '../../src/shared/platform';
import type { GoogleAuth } from '../../src/shared/types';
import { STANDARD_START_FEN as START_FEN } from '../../src/domain/startPosition';
import { playUci } from '../../src/domain/drawRules';
import { FakeTime, MemorySecretStore, seqIds } from './helpers';

// LF-normalized hashes read locally from release v1.0.16, commit 21920ba953859983e3c922b2512e9186754ca2ea.
// Pin the old fixture: changing historical migrations must not silently redefine the upgrade being tested.
const releaseSql = [v1, v2, v3, v4, v5, v6];
const releaseHashes = [
  '431946b2bcc4208699389ee18b53bd9d4a4d0c2f243d0caa946c90206aec4630',
  '5423fdc9c75bf0251b749584bbe75e95be0a4046445db9228ba3234f893d3f63',
  '5975555b73f94460fed19989f74d4fd437bf5e1a813d518759fb70bb9d259f3b',
  'c20dd8588fda38216945dd62c7bc6e35dbfd0e1da8cd3f87fb7e0b6735a37507',
  '3bd1a3defba3084aaebbd067161df05108304c24be3369b1f4b2a5913ee3c6e1',
  'c2245fda273e018a52b975d25600ed6bd8f5d1522a7a960f30ed04912cad8ba5',
];
const e4 = playUci(START_FEN, 'e2e4'), e5 = playUci(e4, 'e7e5'), d4 = playUci(START_FEN, 'd2d4');
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

async function populatedReleaseDb(): Promise<Db> {
  const db = await openSqlJsDb();
  for (const [index, sql] of releaseSql.entries()) {
    expect(createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex')).toBe(releaseHashes[index]);
    await db.exec(sql);
  }
  await db.exec('PRAGMA user_version = 6');
  await db.run(`INSERT INTO player_profile(id,display_name,calibrated_rating,calibrated_puzzle_rating,calibration_status,phase_ratings)
    VALUES(1,'Upgrade fixture',1720,1830,'COMPLETE','{"opening":1700}')`);
  await db.run("INSERT INTO rating_history(id,source,rating) VALUES('rating-old','APP_CALIBRATED',1720)");
  await db.run(`INSERT INTO lichess_link(id,lichess_username,scopes,last_game_sync_ms)
    VALUES(1,'fixture-player','["challenge:write"]',123456)`);
  await db.run(`INSERT INTO games(id,source,player_color,opponent_name,time_control_initial_sec,time_control_increment_sec,
    starting_fen,current_fen,white_clock_ms,black_clock_ms,status,result,termination_reason,pgn_full,analysis_status)
    VALUES('history','OTB_PGN_UPLOAD','WHITE','Fixture opponent',600,0,?,?,590000,589000,'COMPLETED','1/2-1/2','AGREED_DRAW',
      '1. e4 e5 1/2-1/2','DONE')`, [START_FEN, e5]);
  for (const [ply, side, before, after, uci, san] of [
    [1, 'WHITE', START_FEN, e4, 'e2e4', 'e4'], [2, 'BLACK', e4, e5, 'e7e5', 'e5'],
  ]) await db.run(`INSERT INTO game_moves(id,game_id,ply,side,fen_before,fen_after,uci,san,clock_remaining_ms,time_spent_ms)
    VALUES(?,'history',?,?,?,?,?,?,590000,1000)`, [`history-${ply}`, ply, side, before, after, uci, san]);
  await db.run(`INSERT INTO games(id,source,player_color,opponent_name,time_control_initial_sec,time_control_increment_sec,
    starting_fen,current_fen,white_clock_ms,black_clock_ms) VALUES('active','IN_APP_SPARRING','WHITE','Fixture bot',600,0,?,?,600000,600000)`, [START_FEN, START_FEN]);
  await db.run(`INSERT INTO game_moves(id,game_id,ply,side,fen_before,fen_after,uci,san,clock_remaining_ms,time_spent_ms)
    VALUES('active-1','active',1,'WHITE',?,?,'d2d4','d4',592000,8000)`, [START_FEN, d4]);
  await db.run("UPDATE games SET current_fen=?,white_clock_ms=592000 WHERE id='active'", [d4]);
  await db.run(`INSERT INTO repertoires(id,name,color,coverage,arsenal_type)
    VALUES('rep-old','Saved opening','WHITE','WHITE_ALL','CLASSICAL_PRIMARY')`);
  await db.run(`INSERT INTO repertoire_nodes(id,repertoire_id,fen_before,fen_after,uci,san,ply,is_player_move,notes,srs_repetitions,srs_interval_days)
    VALUES('node-old','rep-old',?,?,'e2e4','e4',1,1,'Keep this idea',4,7)`, [START_FEN, e4]);
  await db.run(`INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes)
    VALUES('puzzle-old',?,'["e2e4","e7e5"]',1400,60,90,100,'["opening"]')`, [START_FEN]);
  await db.run("INSERT INTO puzzle_themes(puzzle_id,theme) VALUES('puzzle-old','opening')");
  return db;
}

async function legacyRows(db: Db) {
  const tables = await db.all<{name: string}>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  return Promise.all(tables.map(async ({name}) => {
    const columns = (await db.all<{name: string}>(`PRAGMA table_info(${quote(name)})`)).map(row => row.name);
    const select = columns.map(quote).join(',');
    return {name, select, rows: await db.all(`SELECT ${select} FROM ${quote(name)} ORDER BY ${select}`)};
  }));
}
async function expectLegacyPreserved(db: Db, before: Awaited<ReturnType<typeof legacyRows>>): Promise<void> {
  for (const table of before) expect(await db.all(`SELECT ${table.select} FROM ${quote(table.name)} ORDER BY ${table.select}`), table.name).toEqual(table.rows);
  expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
}

it('upgrades the populated v1.0.16 schema6 database in place without replacing saved rows or positions', async () => {
  const db = await populatedReleaseDb();
  try {
    const before = await legacyRows(db);
    expect(await db.get('PRAGMA user_version')).toEqual({user_version:6});
    expect(await migrate(db)).toBe(17); expect(SCHEMA_VERSION).toBe(17);
    await expectLegacyPreserved(db, before);
    expect(await db.get("SELECT setup_plies FROM puzzles WHERE puzzle_id='puzzle-old'")).toEqual({setup_plies:1});
    expect(await db.get("SELECT player_reflection FROM game_moves WHERE id='history-1'")).toEqual({player_reflection:null});
    expect(await db.get('SELECT COUNT(*) AS n FROM cloud_session')).toEqual({n:0});
    await expect(db.run("DELETE FROM game_moves WHERE id='active-1'")).rejects.toThrow(/active|takeback/i);
    await expect(db.run("UPDATE games SET current_fen=? WHERE id='active'", [START_FEN])).rejects.toThrow(/current_fen|takeback/i);
    await migrate(db); await expectLegacyPreserved(db, before);
  } finally { await db.close(); }
});

it('rolls back a failed forward step including replaced guards, then resumes from the last committed version', async () => {
  const db = await populatedReleaseDb();
  try {
    const before = await legacyRows(db);
    const guard = await db.get("SELECT sql FROM sqlite_master WHERE name='trg_no_move_delete_active'");
    await expect(migrate(db, {8:`${v8}\nSELECT * FROM upgrade_missing_table;`})).rejects.toThrow();
    expect(await db.get('PRAGMA user_version')).toEqual({user_version:7});
    expect(await db.get("SELECT sql FROM sqlite_master WHERE name='trg_no_move_delete_active'")).toEqual(guard);
    expect(await db.get("SELECT name FROM sqlite_master WHERE name='casual_play'")).toBeUndefined();
    await expectLegacyPreserved(db, before);
    await migrate(db); await expectLegacyPreserved(db, before);
  } finally { await db.close(); }
});

it('requires an explicit first-login adoption after upgrading and preserves the saved active game when accepted', async () => {
  const db = await populatedReleaseDb();
  try {
    const before = await legacyRows(db); await migrate(db);
    const identity = {subject:'upgrade-fixture-subject',name:'Google fixture'};
    const auth: GoogleAuth = {async signIn(){return identity;},async restore(){return identity;},async signOut(){},
      async request(){throw new Error('Network is disabled in this test');}};
    const deps = {db,auth,secrets:new MemorySecretStore(),createTempDb:(bytes?:Uint8Array)=>openSqlJsDb(bytes),time:new FakeTime(),ids:seqIds('upgrade')};
    const account = new AccountService(deps);
    await expect(account.signIn()).rejects.toBeInstanceOf(LegacyAccountChoiceError);
    expect(await account.current()).toBeNull(); await expectLegacyPreserved(db, before);
    const player = await account.signIn({adoptLocalData:true, expectedPlayerId:await stablePlayerId(identity.subject)});
    expect((await account.current())?.playerId).toBe(player.playerId);
    await expectLegacyPreserved(db, before);
    expect((await new AccountService(deps).restore())?.playerId).toBe(player.playerId);
    await expectLegacyPreserved(db, before);
  } finally { await db.close(); }
});
