// FR-DATA-01 / FR-DATA-03 / Invariant 4: backup round-trip, restore validation, delete-all.
import { freshDb, migrationSql } from '../shared/testDb';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { BackupService, LICHESS_TOKEN_KEY, checkGameMoves, packBackup, sha256Hex, tableCounts, tablesContaining, unpackBackup, type BackupManifest } from '../../src/services/backup';
import { GameService } from '../../src/services/gameService';
import { importPgn } from '../../src/lichess/gamesSync';
import { FakeEngine, FakeTime, MemorySecretStore, fakeDrawRules, seqIds } from './helpers';
import type { Db } from '../../src/shared/platform';
import schemaV1 from '../../src/data/migrations/001_initial.sql?raw';
import { SCHEMA_VERSION } from '../../src/data/migrate';
import { CasualPlay } from '../../src/services/casualPlay';

const TOKEN = 'lip_SuperSecretToken123';

async function seed(db: Db, time: FakeTime, opts: { finishGame?: boolean; lockedWoodpecker?: boolean } = {}) {
  await db.run("INSERT INTO player_profile (id, display_name, reported_lichess_rapid) VALUES (1, 'Ahil', 1608)");
  await db.run(`INSERT INTO lichess_link (id, lichess_username, scopes) VALUES (1, 'player1', '["study:read"]')`);
  const svc = new GameService({ db, time, ids: seqIds('g'), drawRules: fakeDrawRules(), engine: new FakeEngine(time) });
  const { game } = await svc.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_MASTER', playerColor: 'WHITE', timeControl: { initialSec: 300, incrementSec: 3 } });
  await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 's1' });
  await svc.onAppPause('BACKGROUNDED');
  await svc.onAppResume();
  await svc.commitMove({ gameId: game.gameId, uci: 'd2d4', clientMoveId: 's2' });
  if (opts.finishGame !== false) await svc.resign(game.gameId);
  if (opts.lockedWoodpecker) {
    await db.run("INSERT INTO woodpecker_sets (id, title, target_rating_min, target_rating_max) VALUES ('ws', 'Set', 1500, 1700)");
    for (let i = 0; i < 300; i++) {
      await db.run(`INSERT INTO puzzles (puzzle_id, fen, moves_uci, rating, rating_deviation, popularity, nb_plays, themes) VALUES (?, 'f', '["e2e4"]', 1600, 80, 90, 1000, '["fork"]')`, [`p${i}`]);
      await db.run('INSERT INTO woodpecker_set_puzzles (set_id, puzzle_id, position) VALUES (?, ?, ?)', ['ws', `p${i}`, i]);
    }
    await db.run("UPDATE woodpecker_sets SET locked_at = '2026-11-20T00:00:00.000Z', status = 'ACTIVE' WHERE id = 'ws'");
    await db.run("INSERT INTO woodpecker_cycles (id, set_id, cycle_number, target_duration_days, total_puzzles) VALUES ('wc1', 'ws', 1, 28, 300)");
  }
  return game.gameId;
}

/** Order-independent content checksum of one table. */
async function tableDigest(db: Db, table: string): Promise<string> {
  const rows = await db.all(`SELECT * FROM "${table}"`);
  const lines = rows.map((r) => JSON.stringify(r)).sort();
  return sha256Hex(new TextEncoder().encode(lines.join('\n')));
}

let instance = 0;
it('rolls back if a destination trigger silently skips a puzzle label', async () => {
  const src = await freshDb(), dst = await freshDb();
  try {
    await src.run("INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes) VALUES('new','start','[]',1234,1,2,3,'[]')");
    await src.run("INSERT INTO puzzle_themes VALUES ('new','fork')");
    await dst.run("INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes) VALUES('old','start','[]',1200,1,2,3,'[]')");
    await dst.exec('CREATE TRIGGER skip_label BEFORE INSERT ON puzzle_themes BEGIN SELECT RAISE(IGNORE); END;');
    const service = await makeService(dst);
    await expect(service.restoreBackup(await forge(src))).rejects.toThrow('Incomplete puzzle restore');
    expect(await dst.all('SELECT puzzle_id FROM puzzles')).toEqual([{puzzle_id:'old'}]);
  } finally { await src.close(); await dst.close(); }
});
it('round-trips large puzzle pages, repeated themes and custom opening labels', async () => {
  const src = await freshDb(), dst = await freshDb();
  try {
    await src.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4300)
      INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes)
      SELECT printf('id%05d',i),printf('%0400d',i),'[]',1200,15,5,0,'[]' FROM n`);
    await src.run("INSERT INTO puzzle_themes SELECT puzzle_id,? FROM puzzles", ['♞ "fork"']);
    await src.run("INSERT INTO puzzle_themes SELECT puzzle_id,'extra' FROM puzzles");
    await src.run("INSERT INTO puzzle_openings SELECT puzzle_id,? FROM puzzles", ["King's \\ gambit"]);
    // An atypical numeric value after multiple normal pages forces a mid-copy
    // fallback. Earlier IDs must neither be reinserted nor dropped.
    await src.run("UPDATE puzzles SET rating=1234.25 WHERE puzzle_id='id04200'");
    await src.run("UPDATE puzzles SET game_url=? WHERE puzzle_id='id00001'", ['♞ "line"']);
    const file = await forge(src);
    await (await makeService(dst)).restoreBackup(file);
    for (const table of ['puzzles','puzzle_themes','puzzle_openings']) {
      const sql = 'SELECT * FROM ' + table + ' ORDER BY 1,2';
      expect(await dst.all(sql)).toEqual(await src.all(sql));
    }
  } finally { await src.close(); await dst.close(); }
}, 60000);
async function makeService(db: Db, secrets = new MemorySecretStore(), time = new FakeTime()) {
  // Distinct id prefix per instance (production uses UUIDs; restored audit rows must not collide).
  return new BackupService({ db, secretStore: secrets, time, ids: seqIds(`b${++instance}`), openBytes: (b) => openSqlJsDb(b) });
}

async function manifestOf(dbBytes: Uint8Array, db: Db): Promise<BackupManifest> {
  const v = await db.get<{ user_version: number }>('PRAGMA user_version');
  return { schemaVersion: Number(v!.user_version), createdAt: '2026-11-21T10:00:00.000Z', tableCounts: await tableCounts(db), sha256: await sha256Hex(dbBytes) };
}
/** A correctly checksummed container around the db as it is now (an attacker can always re-sign: the checksum only detects damage). */
async function forge(db: Db): Promise<Uint8Array> {
  const bytes = await db.exportBytes();
  return packBackup(await manifestOf(bytes, db), bytes);
}

describe('BackupService', () => {
  it('records last successful backup only after explicit native-save confirmation, ignoring historical generation stamps',async () => {
    const db=await freshDb(),time=new FakeTime();
    try {
      const service=await makeService(db,new MemorySecretStore(),time);
      await db.run("INSERT INTO audit_log(id,event,detail,created_at) VALUES('historical','BACKUP_EXPORTED','{}',?)",[time.nowIso()]);
      expect(await service.lastSuccessfulExport()).toBeNull();
      const generated=await service.exportBackup();
      expect(await service.lastSuccessfulExport()).toBeNull();
      expect(await db.get("SELECT COUNT(*) c FROM audit_log WHERE event='BACKUP_GENERATED'")).toEqual({ c:1 });
      time.advance(60000);const confirmedAt=time.nowIso();
      await service.confirmExported(generated.manifest);
      expect(await service.lastSuccessfulExport()).toEqual({ savedAt:confirmedAt });
      expect(await db.get("SELECT json_extract(detail,'$.confirmed') confirmed FROM audit_log WHERE event='BACKUP_EXPORTED' AND id<>'historical'")).toEqual({ confirmed:1 });
    } finally { await db.close(); }
  });
  it('exports one consistent snapshot while a foreground result waits for the connection lease', async () => {
    const src = await freshDb(); const dst = await freshDb();
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const gated = (db: Db): Db => ({ ...db, exportBytes: async () => { const bytes = await db.exportBytes(); entered(); await gate; return bytes; } });
    const source: Db = { ...gated(src), exclusive: (fn) => src.exclusive((locked) => fn(gated(locked))) };
    try {
      const exporting = (await makeService(source)).exportBackup();
      await started;
      let wrote = false;
      const result = src.run("INSERT INTO rating_history(id,source,rating) VALUES('later','APP_CALIBRATED',1200)").then(() => { wrote = true; });
      await Promise.resolve(); expect(wrote).toBe(false);
      release(); const backup = await exporting; await result;
      expect(backup.dbBytes.buffer).toBe(backup.bytes.buffer);
      await (await makeService(dst)).restoreBackup(backup.bytes);
      expect(await dst.get('SELECT COUNT(*) c FROM rating_history')).toEqual({ c: 0 });
      expect(await src.get('SELECT COUNT(*) c FROM rating_history')).toEqual({ c: 1 });
    } finally { release(); await src.close(); await dst.close(); }
  });
  it('copies historical tables in bounded pages rather than materializing the complete puzzle database', async () => {
    const src = await freshDb(); const dst = await freshDb();
    try {
      const backup = await (await makeService(src)).exportBackup();
      const service = new BackupService({ db: dst, time: new FakeTime(), secretStore: new MemorySecretStore(), ids: seqIds('paged'), openBytes: async (bytes) => {
        const db = await openSqlJsDb(bytes);
        return { ...db, all: async <T,>(sql: string, params?: unknown[]) => {
          if (/^SELECT \* FROM /i.test(sql) && !/LIMIT/i.test(sql)) throw new Error('Unbounded table copy');
          return db.all<T>(sql, params);
        } };
      } });
      await expect(service.restoreBackup(backup.bytes)).resolves.toBeTruthy();
    } finally { await src.close(); await dst.close(); }
  });
  it('round-trips finished two-player history while keeping runtime registration strict', async () => {
    const src = await freshDb(); const dst = await freshDb(); const time = new FakeTime();
    try {
      const games = new GameService({ db: src, time, ids: seqIds('local'), engine: new FakeEngine(time), drawRules: fakeDrawRules() });
      const { game } = await games.createGame({ mode: 'COACHING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
      await src.run('INSERT INTO local_play(game_id,created_at) VALUES(?,?)', [game.gameId, time.nowIso()]);
      await games.commitLocalPly({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'local-move' });
      await games.finishLocalGame(game.gameId, { kind: 'DRAW' });
      const backup = await (await makeService(src)).exportBackup();
      await (await makeService(dst)).restoreBackup(backup.bytes);
      expect(await tableDigest(dst, 'local_play')).toBe(await tableDigest(src, 'local_play'));
      expect(await tableDigest(dst, 'game_moves')).toBe(await tableDigest(src, 'game_moves'));
      await expect(dst.run('INSERT INTO local_play(game_id,created_at) VALUES(?,?)', [game.gameId, time.nowIso()])).rejects.toThrow(/registered before play/);
    } finally { await src.close(); await dst.close(); }
  });

  it('restores completed casual games with their sealed move archives and strict runtime guards', async () => {
    const src = await freshDb(); const dst = await freshDb(); const time = new FakeTime();
    try {
      const games = new GameService({ db: src, time, ids: seqIds('casual-game'), engine: new FakeEngine(time), drawRules: fakeDrawRules() });
      const { game } = await games.createGame({ mode: 'COACHING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
      const casual = new CasualPlay({ db: src, time, ids: seqIds('branch'), engine: { async analyse() { throw new Error('not needed'); } }, gameCore: games, async assertFairPlay() {} });
      await casual.setup(game.gameId, 'pip');
      await games.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'branch-move' });
      await casual.takeBack(game.gameId);
      await games.resign(game.gameId);
      const backup = await (await makeService(src)).exportBackup();
      await (await makeService(dst)).restoreBackup(backup.bytes);
      expect(await tableDigest(dst, 'casual_play')).toBe(await tableDigest(src, 'casual_play'));
      expect(await tableDigest(dst, 'casual_branches')).toBe(await tableDigest(src, 'casual_branches'));
      await expect(dst.run("INSERT INTO casual_play(game_id,bot_id) VALUES(?,'pip')", [game.gameId])).rejects.toThrow(/Casual play/);
      const row = await src.get<{ id: string; branch_json: string }>('SELECT id,branch_json FROM casual_branches');
      const archive = JSON.parse(row!.branch_json); archive.moves[0].uci = 'e2e5';
      await src.exec('DROP TRIGGER trg_casual_branch_seal');
      await src.run('UPDATE casual_branches SET branch_json=? WHERE id=?', [JSON.stringify(archive), row!.id]);
      const before = await tableDigest(dst, 'games');
      await expect((await makeService(dst)).restoreBackup(await forge(src))).rejects.toMatchObject({ code: 'BACKUP_INCONSISTENT' });
      expect(await tableDigest(dst, 'games')).toBe(before);
    } finally { await src.close(); await dst.close(); }
  });
  it('validates an older backup manifest before upgrading its temporary database', async () => {
    const src = await openSqlJsDb();
    const dst = await freshDb();
    try {
      await src.exec(schemaV1);
      await src.exec('PRAGMA user_version = 1');
      await src.run("INSERT INTO player_profile (id, display_name, reported_lichess_rapid) VALUES (1, 'Older phone', 1608)");
      const bytes = await src.exportBytes();
      const manifest = await manifestOf(bytes, src);
      const restored = await (await makeService(dst)).restoreBackup(packBackup(manifest, bytes));
      expect(restored.schemaVersion).toBe(SCHEMA_VERSION);
      expect(await dst.get('SELECT display_name FROM player_profile')).toEqual({ display_name: 'Older phone' });
      expect(await src.get('PRAGMA user_version')).toEqual({ user_version: 1 });
    } finally { await src.close(); await dst.close(); }
  });
  it('restores a v1.0.16 schema-6 full backup with its game, moves and puzzle data', async () => {
    const src = await openSqlJsDb();
    const dst = await freshDb();
    try {
      const releaseMigrations = [migrationSql.v1, migrationSql.v2, migrationSql.v3, migrationSql.v4, migrationSql.v5, migrationSql.v6];
      for (const [index, sql] of releaseMigrations.entries()) {
        await src.transaction(async (tx) => {
          await tx.exec(sql);
          await tx.exec(`PRAGMA user_version = ${index + 1}`);
        });
      }
      await src.run("INSERT INTO player_profile (id, display_name, reported_lichess_rapid) VALUES (1, 'Legacy Player', 1632)");
      const result = await importPgn(src, '[Result "1-0"]\n\n1. e4 e5 2. Nf3 1-0', { playerColor: 'WHITE' }, { ids: seqIds('legacy') });
      expect(result).toMatchObject({ gameIds: [expect.any(String)], errors: [] });
      await src.run(`INSERT INTO puzzles (puzzle_id, fen, moves_uci, rating, rating_deviation, popularity, nb_plays, themes)
        SELECT 'legacy-puzzle', starting_fen, '["e2e4","e7e5","g1f3"]', 1600, 80, 90, 1000, '["opening"]' FROM games`);
      const dbBytes = await src.exportBytes();
      const manifest = await manifestOf(dbBytes, src);
      expect(manifest).toMatchObject({ schemaVersion: 6, tableCounts: { games: 1, game_moves: 3, puzzles: 1 } });

      // Encode the released container independently so changing the current writer cannot hide a compatibility break.
      const encoder = new TextEncoder();
      const magic = encoder.encode('GFBAK1\n');
      const header = encoder.encode(JSON.stringify(manifest));
      const file = new Uint8Array(magic.length + 4 + header.length + dbBytes.length);
      file.set(magic);
      new DataView(file.buffer).setUint32(magic.length, header.length);
      file.set(header, magic.length + 4);
      file.set(dbBytes, magic.length + 4 + header.length);

      const restored = await (await makeService(dst)).restoreBackup(file);
      expect(restored).toMatchObject({ schemaVersion: SCHEMA_VERSION, tableCounts: { games: 1, game_moves: 3, puzzles: 1 }, restoredActiveGameId: null });
      expect(await dst.get('SELECT display_name, reported_lichess_rapid FROM player_profile')).toEqual({ display_name: 'Legacy Player', reported_lichess_rapid: 1632 });
      expect(await tableDigest(dst, 'games')).toBe(await tableDigest(src, 'games'));
      const movesSql = 'SELECT ply, side, uci, san, fen_before, fen_after FROM game_moves ORDER BY ply';
      expect(await dst.all(movesSql)).toEqual(await src.all(movesSql));
      expect(await dst.get("SELECT puzzle_id, moves_uci, setup_plies FROM puzzles WHERE puzzle_id='legacy-puzzle'")).toEqual({
        puzzle_id: 'legacy-puzzle', moves_uci: '["e2e4","e7e5","g1f3"]', setup_plies: 1,
      });
      expect(await src.get('PRAGMA user_version')).toEqual({ user_version: 6 });
    } finally { await src.close(); await dst.close(); }
  });
  it('round-trip: restored DB matches every table (row counts + checksums); token never included', async () => {
    const time = new FakeTime();
    const src = await freshDb();
    await seed(src, time, { lockedWoodpecker: true });
    const secrets = new MemorySecretStore();
    await secrets.set(LICHESS_TOKEN_KEY, TOKEN);
    const backup = await (await makeService(src, secrets, time)).exportBackup();

    expect(backup.manifest.schemaVersion).toBe(SCHEMA_VERSION);
    expect(backup.manifest.sha256).toBe(await sha256Hex(backup.dbBytes));
    expect(unpackBackup(backup.bytes)?.manifest).toEqual(backup.manifest); // the checksum travels inside the file
    expect(backup.manifest.tableCounts).toEqual(await tableCounts(src));
    expect(backup.manifest.tableCounts.game_moves).toBe(4);
    expect(backup.manifest.tableCounts.woodpecker_set_puzzles).toBe(300);
    expect(new TextDecoder('latin1').decode(backup.bytes)).not.toContain(TOKEN);
    expect(new TextDecoder('latin1').decode(backup.dbBytes)).not.toContain(TOKEN);

    const dst = await freshDb(); // "new phone"
    const result = await (await makeService(dst, secrets, time)).restoreBackup(backup.bytes, backup.manifest);
    const after = await tableCounts(dst);
    for (const [t, c] of Object.entries(backup.manifest.tableCounts)) {
      expect([t, after[t]]).toEqual([t, t === 'audit_log' ? c + 1 : c]);
      if (t !== 'audit_log') expect([t, await tableDigest(dst, t)]).toEqual([t, await tableDigest(src, t)]);
    }
    expect(result.tableCounts).toEqual(after);
    const audit = await dst.all<{ event: string }>('SELECT event FROM audit_log ORDER BY created_at, id');
    expect(audit.map((a) => a.event)).toEqual(['BACKUP_GENERATED', 'BACKUP_RESTORED']);
    expect(await dst.get("SELECT locked_at FROM woodpecker_sets WHERE id = 'ws'")).toEqual({ locked_at: '2026-11-20T00:00:00.000Z' });
    expect(await tablesContaining(dst, TOKEN)).toEqual([]);
  });

  it('export REFUSES while a game is ACTIVE (backup-then-restore would be a takeback) and works after resigning', async () => {
    const time = new FakeTime();
    const src = await freshDb();
    const gameId = await seed(src, time, { finishGame: false });
    const svc = await makeService(src);
    await expect(svc.exportBackup()).rejects.toMatchObject({ code: 'ACTIVE_GAME_IN_PROGRESS', message: expect.stringMatching(/finish or resign the game first/i) });
    const rej = await src.all<{ event: string; detail: string }>("SELECT event, detail FROM audit_log WHERE event = 'BACKUP_EXPORT_REJECTED'");
    expect(rej).toHaveLength(1);
    expect(JSON.parse(rej[0]!.detail)).toMatchObject({ reason: 'ACTIVE_GAME_IN_PROGRESS', gameId });
    expect(await src.get("SELECT COUNT(*) AS c FROM audit_log WHERE event = 'BACKUP_EXPORTED'")).toEqual({ c: 0 });
    const games = new GameService({ db: src, time, ids: seqIds('r'), drawRules: fakeDrawRules(), engine: new FakeEngine(time) });
    await games.resign(gameId);
    const backup = await svc.exportBackup();
    const dst = await freshDb();
    const r = await (await makeService(dst)).restoreBackup(backup.bytes, backup.manifest);
    expect(r.restoredActiveGameId).toBeNull();
    expect(await tableDigest(dst, 'games')).toBe(await tableDigest(src, 'games'));
  });

  it('H-2: a backup that contains an ACTIVE game is rejected (restoring it would be a takeback), with or without manifest', async () => {
    const time = new FakeTime();
    const src = await freshDb();
    await seed(src, time, { finishGame: false });
    const bytes = await src.exportBytes(); // raw file, bypassing the export guard (hand-made or pre-guard backup)
    const dst = await freshDb();
    const before = await tableCounts(dst);
    const svc = await makeService(dst);
    await expect(svc.restoreBackup(await forge(src))).rejects.toMatchObject({ code: 'ACTIVE_GAME_IN_BACKUP' });
    await expect(svc.restoreBackup(bytes, await manifestOf(bytes, src))).rejects.toMatchObject({ code: 'ACTIVE_GAME_IN_BACKUP' });
    expect({ ...(await tableCounts(dst)), audit_log: 0 }).toEqual({ ...before, audit_log: 0 });
    const rows = await dst.all<{ detail: string }>("SELECT detail FROM audit_log WHERE event = 'BACKUP_RESTORE_REJECTED'");
    expect(rows.map((r) => JSON.parse(r.detail).reason)).toEqual(['ACTIVE_GAME_IN_BACKUP', 'ACTIVE_GAME_IN_BACKUP']);
  });

  it('refuses to export when the token appears in any table', async () => {
    const db = await freshDb();
    const secrets = new MemorySecretStore();
    await secrets.set(LICHESS_TOKEN_KEY, TOKEN);
    await db.run('INSERT INTO audit_log (id, event, detail) VALUES (?, ?, ?)', ['a1', 'OOPS', JSON.stringify({ t: TOKEN })]);
    await expect((await makeService(db, secrets)).exportBackup()).rejects.toMatchObject({ code: 'TOKEN_IN_DATABASE' });
  });

  it('restore rejects a wrong schema version and writes an audit_log row', async () => {
    const src = await freshDb();
    await src.exec('PRAGMA user_version = 99');
    const bytes = await forge(src);
    const dst = await freshDb();
    const before = await tableCounts(dst);
    await expect((await makeService(dst)).restoreBackup(bytes)).rejects.toMatchObject({ code: 'SCHEMA_VERSION_MISMATCH' });
    const rows = await dst.all<{ event: string; detail: string }>('SELECT event, detail FROM audit_log');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.event).toBe('BACKUP_RESTORE_REJECTED');
    expect(JSON.parse(rows[0]!.detail)).toMatchObject({ reason: 'SCHEMA_VERSION_MISMATCH', found: 99, expected: SCHEMA_VERSION });
    expect({ ...(await tableCounts(dst)), audit_log: 0 }).toEqual(before);
  });

  it('restore rejects a damaged file (checksum) and garbage bytes', async () => {
    const src = await freshDb();
    const backup = await (await makeService(src)).exportBackup();
    const dst = await freshDb();
    const svc = await makeService(dst);
    await expect(svc.restoreBackup(backup.bytes, { ...backup.manifest, sha256: '0'.repeat(64) })).rejects.toMatchObject({ code: 'BACKUP_CHECKSUM_MISMATCH' });
    await expect(svc.restoreBackup(new TextEncoder().encode('definitely not sqlite'))).rejects.toMatchObject({ code: 'BACKUP_INVALID' });
  });

  it('H-2: the embedded checksum is always verified (flipped byte, truncated file, swapped manifest) and a bare file needs a manifest', async () => {
    const time = new FakeTime();
    const src = await freshDb();
    await seed(src, time);
    const backup = await (await makeService(src)).exportBackup();
    const dst = await freshDb();
    const svc = await makeService(dst);
    const flipped = backup.bytes.slice();
    flipped[flipped.length - 100] = flipped[flipped.length - 100]! ^ 0xff;
    await expect(svc.restoreBackup(flipped)).rejects.toMatchObject({ code: 'BACKUP_CHECKSUM_MISMATCH' });
    await expect(svc.restoreBackup(backup.bytes.slice(0, backup.bytes.length - 4096))).rejects.toMatchObject({ code: 'BACKUP_CHECKSUM_MISMATCH' });
    // Embedded manifest says one thing, an explicit manifest says another.
    await expect(svc.restoreBackup(backup.bytes, { ...backup.manifest, sha256: '1'.repeat(64) })).rejects.toMatchObject({ code: 'BACKUP_CHECKSUM_MISMATCH' });
    // A bare SQLite file carries no checksum: refused unless one is supplied and matches.
    await expect(svc.restoreBackup(backup.dbBytes)).rejects.toMatchObject({ code: 'BACKUP_CHECKSUM_MISSING' });
    await expect(svc.restoreBackup(backup.dbBytes, backup.manifest)).resolves.toMatchObject({ restoredActiveGameId: null });
    expect(await tableCounts(dst).then((c) => c.games)).toBe(1);
  });

  it('H-2: tableCounts / schemaVersion in the manifest must describe the file', async () => {
    const src = await freshDb();
    await seed(src, new FakeTime());
    const bytes = await src.exportBytes();
    const m = await manifestOf(bytes, src);
    const svc = await makeService(await freshDb());
    await expect(svc.restoreBackup(packBackup({ ...m, tableCounts: { ...m.tableCounts, games: 7 } }, bytes))).rejects.toMatchObject({ code: 'BACKUP_INVALID' });
    await expect(svc.restoreBackup(packBackup({ ...m, schemaVersion: 1 }, bytes))).rejects.toMatchObject({ code: 'BACKUP_INVALID' });
  });

  describe('H-2: FEN / move consistency re-check on restore', () => {
    /** Applies a doctoring step to a copy of a finished game's database (triggers dropped = hand-edited file) and tries to restore it. */
    async function restoreDoctored(doctor: (db: Db, gameId: string) => Promise<void>) {
      const src = await freshDb();
      const gameId = await seed(src, new FakeTime());
      for (const t of ['trg_no_move_rewrite', 'trg_game_status_transition', 'trg_active_fen_follows_moves', 'trg_active_clock_flow', 'trg_move_extends_active_game'])
        await src.exec(`DROP TRIGGER IF EXISTS ${t}`);
      await doctor(src, gameId);
      const dst = await freshDb();
      const svc = await makeService(dst);
      return { err: await svc.restoreBackup(await forge(src)).then(() => null, (e: unknown) => e), dst };
    }

    it('accepts an untouched backup', async () => {
      expect((await restoreDoctored(async () => {})).err).toBeNull();
    });

    it.each([
      ['an illegal move', "UPDATE game_moves SET uci = 'e2e5' WHERE game_id = ? AND ply = 3"],
      ['a rewritten position', "UPDATE game_moves SET fen_after = fen_before WHERE game_id = ? AND ply = 4"],
      ['a removed move (history rewound)', 'DELETE FROM game_moves WHERE game_id = ? AND ply = 4'],
      ['a wrong side', "UPDATE game_moves SET side = 'BLACK' WHERE game_id = ? AND ply = 1"],
      ['a current_fen that is not the last move', "UPDATE games SET current_fen = (SELECT fen_before FROM game_moves WHERE game_id = games.id AND ply = 4)"],
      ['a different starting position', "UPDATE games SET starting_fen = '8/8/8/8/8/8/8/K6k w - - 0 1'"],
    ])('rejects %s', async (_name, sql) => {
      const { err, dst } = await restoreDoctored(async (db, id) => { await db.run(sql, sql.includes('?') ? [id] : []); });
      expect(err).toMatchObject({ code: 'BACKUP_INCONSISTENT' });
      expect(await tableCounts(dst).then((c) => c.games)).toBe(0); // nothing was restored
    });

    it('checkGameMoves: castling in either UCI spelling and promotion replay fine; a gap in plies is caught', () => {
      const m = (ply: number, side: string, before: string, after: string, uci: string) => ({ game_id: 'g', ply, side, fen_before: before, fen_after: after, uci });
      const f0 = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
      const f1 = 'r3k2r/8/8/8/8/8/8/R4RK1 b kq - 1 1';
      expect(checkGameMoves(f0, f1, [m(1, 'WHITE', f0, f1, 'e1g1')])).toBeNull();
      expect(checkGameMoves(f0, f1, [m(1, 'WHITE', f0, f1, 'e1h1')])).toBeNull();
      expect(checkGameMoves(f0, f1, [m(2, 'WHITE', f0, f1, 'e1g1')])).toMatch(/ply 2 found where 1/);
    });
  });

  it('restore refuses while a game is ACTIVE on this phone (no restore-as-takeback)', async () => {
    const time = new FakeTime();
    const src = await freshDb();
    await seed(src, time);
    const backup = await (await makeService(src)).exportBackup();
    const dst = await freshDb();
    await seed(dst, new FakeTime(), { finishGame: false });
    await expect((await makeService(dst)).restoreBackup(backup.bytes)).rejects.toMatchObject({ code: 'ACTIVE_GAME_IN_PROGRESS' });
  });

  it('M-6: deleteAllData refuses while a game is ACTIVE and changes nothing', async () => {
    const db = await freshDb();
    const gameId = await seed(db, new FakeTime(), { finishGame: false });
    const secrets = new MemorySecretStore();
    await secrets.set(LICHESS_TOKEN_KEY, TOKEN);
    const before = await tableCounts(db);
    await expect((await makeService(db)).deleteAllData(secrets)).rejects.toMatchObject({ code: 'ACTIVE_GAME_IN_PROGRESS', message: expect.stringMatching(/resign/i) });
    expect(await tableCounts(db)).toEqual(before);
    expect(await secrets.get(LICHESS_TOKEN_KEY)).toBe(TOKEN);
    expect(await db.get('SELECT status FROM games WHERE id = ?', [gameId])).toEqual({ status: 'ACTIVE' });
  });

  it.each([['WHITE', '0-1'], ['BLACK', '1-0']] as const)('M-6: with resignActiveGame a %s player\'s game is first completed as a loss (clock frozen), then everything is erased', async (color, result) => {
    const db = await freshDb();
    const gameId = await seed(db, new FakeTime(), { finishGame: false });
    if (color === 'BLACK') { // make the player Black (allowed while no move depends on it: patch the raw row, bypassing identity guard)
      await db.exec('DROP TRIGGER trg_active_game_identity');
      await db.run("UPDATE games SET player_color = 'BLACK' WHERE id = ?", [gameId]);
    }
    // Spy: capture the game row right before the wipe deletes it.
    let atWipe: Record<string, unknown> | undefined;
    const spy: Db = { ...db, transaction: (fn) => db.transaction(async (tx) => fn({ ...tx, run: async (sql, params) => {
      if (/^DELETE FROM "games"/.test(sql)) atWipe = await tx.get('SELECT status, result, termination_reason, clock_running_since FROM games WHERE id = ?', [gameId]);
      return tx.run(sql, params);
    } })) };
    const secrets = new MemorySecretStore();
    await secrets.set(LICHESS_TOKEN_KEY, TOKEN);
    await new BackupService({ db: spy, secretStore: secrets, time: new FakeTime(), ids: seqIds('d'), openBytes: (b) => openSqlJsDb(b) })
      .deleteAllData(secrets, { resignActiveGame: true });
    expect(atWipe).toEqual({ status: 'COMPLETED', result, termination_reason: 'RESIGNATION', clock_running_since: null });
    expect(Object.values(await tableCounts(db)).every((c) => c === 0)).toBe(true);
    expect(await secrets.get(LICHESS_TOKEN_KEY)).toBeNull();
  });

  it('deleteAllData empties every table (incl. a locked Woodpecker set and a finished game) and removes the token', async () => {
    const db = await freshDb();
    await seed(db, new FakeTime(), { lockedWoodpecker: true });
    const secrets = new MemorySecretStore();
    await secrets.set(LICHESS_TOKEN_KEY, TOKEN);
    await secrets.set('other_key', 'kept');
    await (await makeService(db, new MemorySecretStore())).deleteAllData(secrets);
    const counts = await tableCounts(db);
    expect(Object.values(counts).every((c) => c === 0)).toBe(true);
    expect(await secrets.get(LICHESS_TOKEN_KEY)).toBeNull();
    expect(await secrets.get('other_key')).toBe('kept');
    // Database is still usable afterwards.
    const svc = new GameService({ db, time: new FakeTime(), ids: seqIds('z'), drawRules: fakeDrawRules(), engine: new FakeEngine() });
    await expect(svc.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_MASTER', playerColor: 'WHITE', timeControl: { initialSec: 60, incrementSec: 0 } })).resolves.toBeTruthy();
  });
});

it('keeps the original data if closing the temporary backup fails before commit', async () => {
  const src = await freshDb(), dst = await freshDb();
  try {
    await dst.run("INSERT INTO player_profile (id, display_name) VALUES (1, 'Current')");
    const backup = await forge(src);
    let closes = 0;
    const service = new BackupService({db:dst, time:new FakeTime(), secretStore:new MemorySecretStore(), ids:seqIds('rollback'),
      openBytes:async bytes => {
        const db = await openSqlJsDb(bytes);
        const close = db.close.bind(db);
        db.close = async () => { closes++; await close(); throw new Error('Temporary close failed'); };
        return db;
      }});
    await expect(service.restoreBackup(backup)).rejects.toThrow('Temporary close failed');
    expect(closes).toBe(1);
    expect(await dst.get('SELECT display_name FROM player_profile WHERE id=1')).toEqual({display_name:'Current'});
  } finally {await src.close(); await dst.close();}
});
