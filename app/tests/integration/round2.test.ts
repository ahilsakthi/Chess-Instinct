// Integration round 2 over the REAL services adapter (sql.js + Node engine + mock Lichess HTTP): C-1 file hand-off,
// C-3 first-run puzzle pack, C-4/M-3 bot game persistence + reconnect + lock lifetime, H-2 restore messages,
// H-5 notification permission + cancel, H-10 reminders, H-11 maintenance, M-2 review-only analysis, M-6 delete-all,
// M-7 Novelty Lab job.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { createRealServices, type RealServicesDeps, type RealServicesHandle } from '../../src/integration/realServices';
import { importPgn } from '../../src/lichess/gamesSync';
import { playUci } from '../../src/domain/drawRules';
import type { DeviceBudgets, UciEngine } from '../../src/shared/types';
import type { Db, HttpRequest, LineStream, NdjsonStreamClient } from '../../src/shared/platform';
import type { ExportResult } from '../../src/platform/backupShare';
import type { ReminderSpec } from '../../src/platform/reminderPlan';
import type { ReminderScheduler } from '../../src/platform/reminders';
import type { PackSource } from '../../src/data/puzzlePack';
import { freshDb } from '../shared/testDb';
import { MemorySecretStore, seqIds } from '../data/helpers';
import { FakeClock, MockHttp, flush, json } from '../lichess/helpers';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const SMALL: DeviceBudgets['perMode'] = { SPARRING: { depth: 4, movetimeMs: 100 }, ANALYSIS: { depth: 6 }, COACH_LIVE: { depth: 6 }, COACHING: { depth: 4, movetimeMs: 100 }, ENDGAME: { depth: 4, movetimeMs: 100 }, LINE_TEST: { depth: 4, movetimeMs: 100 } };
const SCOPES = ['study:read', 'study:write', 'board:play', 'challenge:write'];
const OTB = `[Event "club"]\n[White "Ahil"]\n[Black "Rival"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 Nb8 10. d4 Nbd7 1-0`;

class Stream implements LineStream {
  closed = false; done: Promise<void>; private res!: () => void; private rej!: (e: Error) => void;
  constructor(readonly req: HttpRequest, readonly onLine: (l: string) => void) { this.done = new Promise((a, b) => { this.res = a; this.rej = b; }); this.done.catch(() => undefined); }
  close() { this.closed = true; this.res(); }
  fail(msg = 'lichess stream ended: timeout') { this.rej(new Error(msg)); }
}
class MultiStream implements NdjsonStreamClient {
  opens: Stream[] = [];
  open(req: HttpRequest, onLine: (l: string) => void) { const s = new Stream(req, onLine); this.opens.push(s); return s; }
  get last() { return this.opens[this.opens.length - 1]!; }
}
const gameFull = (moves = '', status = 'started', winner?: string) => JSON.stringify({
  type: 'gameFull', id: 'bot00001', white: { id: 'ahil', name: 'Ahil' }, black: { id: 'maia1', name: 'maia1', title: 'BOT' },
  state: { type: 'gameState', moves, wtime: 600000, btime: 600000, status, ...(winner ? { winner } : {}) },
});

function spyEngine(eng: UciEngine, onAnalyse: (n: number) => void): EngineBridge {
  let n = 0;
  const spied: UciEngine = {
    get impl() { return eng.impl; }, init: () => eng.init(), setOption: (a, b) => eng.setOption(a, b), newGame: () => eng.newGame(),
    analyse: async (f, l) => { onAnalyse(++n); return eng.analyse(f, l); }, stop: () => eng.stop(), quit: async () => undefined,
  };
  return new EngineBridge({ wasm: async () => spied });
}

describe('integration round 2 (real services)', () => {
  let eng: UciEngine;
  beforeAll(async () => { eng = await createNodeEngine(); }, 60000);
  afterAll(async () => { await eng.quit(); });

  async function newDb(extra?: (db: Db) => Promise<void>) {
    const db = await freshDb();
    await db.run('INSERT INTO player_profile (id, display_name, device_budgets) VALUES (1, ?, ?)',
      ['Me', JSON.stringify({ perMode: SMALL, threads: 1, hashMb: 16, lc0Enabled: false, measuredAt: '2026-11-21T00:00:00Z' })]);
    await extra?.(db);
    return db;
  }
  async function boot(db: Db, o: Partial<RealServicesDeps> & { signedIn?: string[]; engine?: EngineBridge; secrets?: MemorySecretStore; clock?: FakeClock } = {}) {
    const secrets = o.secrets ?? new MemorySecretStore();
    if (o.signedIn && !(await db.get('SELECT 1 FROM lichess_link WHERE id = 1'))) {
      await secrets.set('lichess_token', 'tok');
      await db.run("INSERT INTO lichess_link (id, lichess_username, scopes, last_game_sync_ms, linked_at) VALUES (1, 'Ahil', ?, 0, '2026-11-21T00:00:00Z')", [JSON.stringify(o.signedIn)]);
    }
    const clock = o.clock ?? new FakeClock();
    const http = o.http ?? new MockHttp();
    const { signedIn: _s, engine: _e, secrets: _sec, clock: _c, ...rest } = o;
    const deps: RealServicesDeps = {
      db, engine: o.engine ?? new EngineBridge({ wasm: async () => eng }), secrets, time: clock, scheduler: clock, ids: seqIds(`r${Math.random().toString(36).slice(2, 6)}`),
      http, connectivity: { isOnline: async () => true }, openBytes: (b) => openSqlJsDb(b),
      timers: { setInterval: () => 1, clearInterval: () => undefined }, analyseOnStart: false, seedDefaultSets: false, maintenanceOnStart: false, ...rest,
    };
    const H = await createRealServices(deps);
    return { H, s: H.services, db, clock, http, secrets };
  }

  // ------------------------------------------------------------------------------------------------ C-3
  describe('C-3 first-run puzzle pack', () => {
    const dir = fileURLToPath(new URL('../tools/fixtures/pack/', import.meta.url));
    const files: Record<string, Uint8Array | string> = {
      'packs/puzzles.manifest.json': readFileSync(`${dir}puzzles.manifest.json`, 'utf8'),
      'packs/puzzles.ndjson.gz': new Uint8Array(readFileSync(`${dir}puzzles.ndjson.gz`)),
    };
    const source = (f: Record<string, Uint8Array | string>): PackSource => ({
      async readText(p) { const v = f[p]; return v === undefined ? null : typeof v === 'string' ? v : new TextDecoder().decode(v); },
      async readBytes(p) { const v = f[p]; return v === undefined ? null : typeof v === 'string' ? new TextEncoder().encode(v) : v; },
    });
    const puzzles = async (db: Db) => Number((await db.get<{ c: number }>('SELECT COUNT(*) c FROM puzzles'))!.c);

    it('imports in the background at start-up with progress, is skipped on the next start, and is restored after delete-all', async () => {
      const db = await newDb();
      const { H } = await boot(db, { puzzlePack: { source: source(files), batchRows: 2 } });
      const seen: string[] = [];
      H.puzzlePack.subscribe((p) => seen.push(`${p.status}:${p.imported}/${p.total}`));
      await H.idle();
      expect(H.puzzlePack.progress()).toMatchObject({ status: 'IMPORTED', imported: 5, total: 5 });
      expect(await puzzles(db)).toBe(5);
      expect(seen.at(-1)).toBe('IMPORTED:5/5');
      // next start: marker row found, nothing read twice
      const second = await boot(db, { puzzlePack: { source: source(files) } });
      await second.H.idle();
      expect(second.H.puzzlePack.progress().status).toBe('ALREADY_IMPORTED');
      // delete-all removes user data AND shipped tables, then the app asset is imported again
      await second.s.backup.deleteAllData();
      await second.H.idle();
      expect(await puzzles(db)).toBe(5);
      expect(second.H.puzzlePack.progress().status).toBe('IMPORTED');
    });

    it('a missing pack is not an error; a broken pack fails loudly in the status and the audit log but never blocks start-up', async () => {
      const db = await newDb();
      const none = await boot(db, { puzzlePack: { source: source({}) } });
      await none.H.idle();
      expect(none.H.puzzlePack.progress()).toMatchObject({ status: 'NO_PACK' });
      const db2 = await newDb();
      const bad = await boot(db2, { puzzlePack: { source: source({ ...files, 'packs/puzzles.ndjson.gz': new Uint8Array([1, 2, 3]) }) } });
      await bad.H.idle();
      expect(bad.H.puzzlePack.progress()).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/SHA-256/) });
      expect(await puzzles(db2)).toBe(0);
      expect(Number((await db2.get<{ c: number }>("SELECT COUNT(*) c FROM audit_log WHERE event = 'PUZZLE_PACK_IMPORT_FAILED'"))!.c)).toBe(1);
      expect((await bad.s.gameService.listGames()).length).toBe(0); // the app is up
    });

    it('restore re-imports the pack when the backup has no puzzles', async () => {
      const src = await newDb();
      const a = await boot(src);
      const file = await a.s.backup.export();
      const db = await newDb();
      const b = await boot(db, { puzzlePack: { source: source(files) } });
      await b.H.idle();
      expect(await b.s.backup.restore(file.bytes)).toMatchObject({ ok: true });
      await b.H.idle();
      expect(await puzzles(db)).toBe(5);
    });
  });

  // ------------------------------------------------------------------------------------------------ C-1
  describe('C-1 native file hand-off', () => {
    const exporter = (result: Partial<ExportResult> | Error) => {
      const calls: Array<{ name: string; size: number; via?: string; mime?: string }> = [];
      const fn: RealServicesDeps['exportFile'] = async (bytes, name, opts) => {
        calls.push({ name, size: bytes.byteLength, via: opts?.via, mime: opts?.mimeType });
        if (result instanceof Error) throw result;
        return { ok: false, via: opts?.via ?? 'saveAs', ...result };
      };
      return { fn, calls };
    };

    it('backup: saved only when the native layer says so; cancel / failure are reported, never "ready"', async () => {
      const ok = exporter({ ok: true, uri: 'content://backup' });
      const a = await boot(await newDb(), { exportFile: ok.fn });
      expect(await a.s.backup.lastSuccessfulExport?.()).toBeNull();
      await a.s.backup.export();
      expect(await a.s.backup.lastSuccessfulExport?.()).toBeNull();
      const r = await a.H.files.exportBackup();
      const confirmed = await a.s.backup.lastSuccessfulExport?.();
      expect(confirmed).toEqual({ savedAt: a.clock.nowIso() });
      expect(r).toMatchObject({ ok: true, via: 'saveAs', fileName: expect.stringMatching(/^chessboom-\d{4}-\d{2}-\d{2}\.gfbak$/) });
      expect(ok.calls[0]).toMatchObject({ via: 'saveAs', mime: 'application/octet-stream' });
      expect(ok.calls[0]!.size).toBeGreaterThan(1000);
      const cancel = await (await boot(await newDb(), { exportFile: exporter({ ok: false, cancelled: true }).fn })).H.files.exportBackup();
      expect(cancel).toMatchObject({ ok: false, cancelled: true });
      const boom = await (await boot(await newDb(), { exportFile: exporter(new Error('SAF denied')).fn })).H.files.exportBackup();
      expect(boom).toMatchObject({ ok: false, error: 'SAF denied' });
      const none = await (await boot(await newDb())).H.files.exportBackup();
      expect(none).toMatchObject({ ok: false, error: expect.stringMatching(/not available/) });
      for (const outcome of [{ ok: false, cancelled: true }, new Error('SAF denied')]) {
        const failed = await boot(await newDb(), { exportFile: exporter(outcome).fn });
        await failed.H.files.exportBackup();
        expect(await failed.s.backup.lastSuccessfulExport?.()).toBeNull();
      }
    });

    it('backup mid-game is refused with the reason (and nothing is handed to the exporter)', async () => {
      const ex = exporter({ ok: true });
      const a = await boot(await newDb(), { exportFile: ex.fn });
      await a.s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 5 } });
      expect(await a.H.files.exportBackup()).toMatchObject({ ok: false, error: expect.stringMatching(/finish or resign/i) });
      expect(ex.calls).toHaveLength(0);
    });

    it('self-report goes out as PDF / Markdown through the share sheet', async () => {
      const ex = exporter({ ok: true });
      const a = await boot(await newDb(), { exportFile: ex.fn });
      expect(await a.H.files.exportSelfReport('pdf')).toMatchObject({ ok: true, via: 'share', fileName: expect.stringMatching(/^self-report-.*\.pdf$/) });
      expect(await a.H.files.exportSelfReport('md')).toMatchObject({ ok: true, fileName: expect.stringMatching(/\.md$/) });
      expect(ex.calls.map((c) => [c.via, c.mime])).toEqual([['share', 'application/pdf'], ['share', 'text/markdown']]);
    });

    it('explanation reports are consumed only after a confirmed hand-off', async () => {
      const db = await newDb();
      const fail = await boot(db, { exportFile: exporter({ ok: false, cancelled: true }).fn });
      await fail.s.coach.reportExplanation({ templateIds: ['t1'], note: 'wrong idea' });
      expect(await fail.s.coach.pendingReports()).toBe(1);
      expect(await fail.H.files.exportExplanationReports()).toMatchObject({ ok: false, count: 1 });
      expect(await fail.s.coach.pendingReports()).toBe(1); // still pending: nothing was lost
      const good = await boot(db, { exportFile: exporter({ ok: true }).fn });
      expect(await good.H.files.exportExplanationReports()).toMatchObject({ ok: true, count: 1 });
      expect(await good.s.coach.pendingReports()).toBe(0);
      expect(await good.H.files.exportExplanationReports()).toMatchObject({ ok: false, count: 0, error: expect.stringMatching(/no new/) });
    });
  });

  // ------------------------------------------------------------------------------------------------ H-2 / M-6
  describe('H-2 restore messages and M-6 delete-all', () => {
    it('restore surfaces readable reasons for a damaged / foreign file and changes nothing', async () => {
      const a = await boot(await newDb());
      const file = await a.s.backup.export();
      const damaged = file.bytes.slice(); damaged[damaged.length - 5] = damaged[damaged.length - 5]! ^ 0xff;
      const db = await newDb();
      const b = await boot(db);
      expect(await b.s.backup.restore(damaged)).toEqual({ ok: false, message: expect.stringMatching(/damaged.*checksum/i) });
      expect(await b.s.backup.restore(new TextEncoder().encode('hello'))).toEqual({ ok: false, message: expect.stringMatching(/not a Chess Boy backup/i) });
      expect(await b.s.backup.restore(file.bytes)).toMatchObject({ ok: true });
    });

    it('delete-all refuses a live game WITHOUT side effects; the explicit option resigns it (a recorded loss) and then wipes', async () => {
      const secrets = new MemorySecretStore();
      const db = await newDb();
      const a = await boot(db, { signedIn: SCOPES, secrets });
      const g = await a.s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 5 } });
      await expect(a.s.backup.deleteAllData()).rejects.toThrow(/Resign your game in progress first/);
      expect(await secrets.get('lichess_token')).toBe('tok'); // not signed out
      expect(Number((await db.get<{ c: number }>("SELECT COUNT(*) c FROM games WHERE status = 'ACTIVE'"))!.c)).toBe(1);
      expect((await a.s.gameService.getActiveGame())!.id).toBe(g.id); // still playable
      await a.H.extras.backup.deleteAllData({ resignActiveGame: true });
      expect(await secrets.get('lichess_token')).toBeNull();
      expect(Number((await db.get<{ c: number }>('SELECT COUNT(*) c FROM games'))!.c)).toBe(0);
      expect(await a.s.gameService.getActiveGame()).toBeNull();
    });

    it('delete-all clears the reminders it scheduled', async () => {
      const cancels: number[] = [];
      const reminders: ReminderScheduler = { available: true, async apply() { return { permission: 'granted', scheduled: 0 }; }, async cancelAll() { cancels.push(1); } };
      const a = await boot(await newDb(), { reminders });
      await a.s.backup.deleteAllData();
      expect(cancels).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------------------------------------------ H-5
  describe('H-5 notification permission, cancel and timeout', () => {
    function notifier() {
      const log: string[] = []; const cb: { cancel: () => void; timeout: () => void } = { cancel: () => undefined, timeout: () => undefined };
      return { log, cb, n: {
        async ensureNotificationPermission() { log.push('permission'); return 'granted'; },
        async start() { log.push('start'); return true; }, async update() { /* progress */ }, async stop() { log.push('stop'); },
        onCancelRequested(fn: () => void) { cb.cancel = fn; return () => undefined; }, onTimeout(fn: () => void) { cb.timeout = fn; return () => undefined; },
      } };
    }
    const pending = async (db: Db) => (await db.get<{ analysis_status: string }>('SELECT analysis_status FROM games LIMIT 1'))!.analysis_status;

    it('asks for permission before start and keeps a deliberate stop until the player restarts analysis', async () => {
      const db = await newDb();
      expect((await importPgn(db, OTB, { playerName: 'Ahil' }, { ids: seqIds('o') })).gameIds).toHaveLength(1);
      const nt = notifier();
      let calls = 0;
      const a = await boot(db, { analyseOnStart: true, notifier: nt.n, engine: spyEngine(eng, (n) => { calls = n; if (n === 3) nt.cb.cancel(); }) });
      await a.H.idle();
      expect(nt.log.indexOf('permission')).toBeGreaterThanOrEqual(0);
      expect(nt.log.indexOf('permission')).toBeLessThan(nt.log.indexOf('start'));
      expect(nt.log.at(-1)).toBe('stop');
      expect(calls).toBe(3); // nothing was analysed after the cancel
      const [game] = await a.s.gameService.listGames();
      expect(game?.analysisStatus).toBe('CANCELLED');
      const b = await boot(db, { analyseOnStart: true });
      await b.H.idle();
      expect((await b.s.gameService.listGames())[0]?.analysisStatus).toBe('CANCELLED');
      await b.s.gameService.retryAnalysis!(game!.id);
      await b.H.idle();
      expect(await pending(db)).toBe('DONE');
    }, 60000);

    it('the Android service timeout aborts the same way', async () => {
      const db = await newDb();
      await importPgn(db, OTB, { playerName: 'Ahil' }, { ids: seqIds('o') });
      const nt = notifier();
      const a = await boot(db, { analyseOnStart: true, notifier: nt.n, engine: spyEngine(eng, (n) => { if (n === 2) nt.cb.timeout(); }) });
      await a.H.idle();
      expect(await pending(db)).toBe('PENDING');
    }, 60000);
  });

  // ------------------------------------------------------------------------------------------------ M-2
  describe('M-2 review-only analysis', () => {
    it('only positions of a finished game (or a legal side variation from one) can be analysed', async () => {
      const db = await newDb();
      const { gameIds } = await importPgn(db, OTB, { playerName: 'Ahil' }, { ids: seqIds('o') });
      const a = await boot(db);
      const gameId = gameIds[0]!;
      const afterE4 = playUci(START, 'e2e4');
      const afterE4E5 = playUci(afterE4, 'e7e5');
      expect((await a.s.gameService.analysePosition(afterE4)).length).toBeGreaterThan(0); // an exact game position
      expect((await a.s.gameService.analysePosition(START)).length).toBeGreaterThan(0);  // the start position
      const free = '8/8/8/4k3/8/8/8/4K2Q w - - 0 1';
      await expect(a.s.gameService.analysePosition(free)).rejects.toThrow(/own finished games/);
      const ana = a.H.extras.gameService.analysePosition;
      // a side variation from ply 2 (after 1.e4 e5): 2.Nc3 is not the game move, but it is derived from the game
      const afterNc3 = playUci(afterE4E5, 'b1c3');
      expect((await ana(afterNc3, { gameId, fromPly: 2, variation: ['b1c3'] })).length).toBeGreaterThan(0);
      // the claimed FEN must be what the variation really reaches
      await expect(ana(free, { gameId, fromPly: 2, variation: ['b1c3'] })).rejects.toThrow(/own finished games/);
      await expect(ana(afterNc3, { gameId, fromPly: 2, variation: ['b1b5'] })).rejects.toThrow(/own finished games/); // illegal move
      await expect(ana(afterNc3, { gameId: 'nope', fromPly: 2, variation: ['b1c3'] })).rejects.toThrow(/own finished games/);
      await expect(ana(afterNc3, { gameId, fromPly: 999, variation: ['b1c3'] })).rejects.toThrow(/own finished games/);
      await expect(ana(afterNc3, { gameId, fromPly: -1, variation: [] })).rejects.toThrow(/own finished games/);
      await expect(ana(afterE4, { gameId, fromPly: 0, variation: ['e2e4'] })).resolves.toBeTruthy();
    });

    it('a game still in progress is not a reviewed game: its positions are refused', async () => {
      const a = await boot(await newDb());
      const g = await a.s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 5 } });
      await expect(a.s.gameService.analysePosition(g.fen)).rejects.toThrow(/locked/i); // live-game lock comes first
    });
  });

  // ------------------------------------------------------------------------------------------------ M-9
  describe('M-9 structure playbooks follow the player\'s repertoire (FR-MID-01)', () => {
    it('alphabetical with no repertoire; otherwise most-played-in-my-repertoire first, ties by title', async () => {
      const db = await newDb();
      const a = await boot(db);
      const plain = (await a.s.training.middlegame.playbooks()).map((p) => p.title);
      expect(plain.length).toBeGreaterThanOrEqual(12);
      expect(plain).toEqual([...plain].sort());
      const rep = await a.H.core.training.repertoire.create({ name: 'Mine', color: 'BLACK', coverage: 'BLACK_VS_E4', arsenalType: 'CLASSICAL_PRIMARY' });
      await a.H.core.training.repertoire.importPgn(rep, '1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6 6. Be3 e5 7. Nb3 *');
      const nodes = await db.all<{ id: string }>('SELECT id FROM repertoire_nodes ORDER BY ply');
      const eco = ['B36', 'B37', 'B38', 'C97', 'D35', 'D36'];
      for (const [i, c] of eco.entries()) await db.run('UPDATE repertoire_nodes SET eco_code = ? WHERE id = ?', [c, nodes[i]!.id]);
      const ordered = (await a.s.training.middlegame.playbooks()).map((p) => p.title);
      expect(ordered.slice(0, 3)).toEqual(['Maroczy Bind', 'Carlsbad structure (QGD Exchange)', 'Closed Spanish centre (e4/d4 against e5/d6)']);
      expect(ordered.slice(3)).toEqual(plain.filter((t) => !ordered.slice(0, 3).includes(t)));
      // an inactive repertoire no longer shapes the order
      await a.H.core.training.repertoire.setActive(rep, false);
      expect((await a.s.training.middlegame.playbooks()).map((p) => p.title)).toEqual(plain);
    });
  });

  // ------------------------------------------------------------------------------------------------ C-4 / M-3
  describe('C-4 / M-3 bot game: persisted, resumed, locked until Lichess confirms the end', () => {
    function lichess(playing: () => ReturnType<typeof json> = () => json(200, { nowPlaying: [{ gameId: 'bot00001', fullId: 'bot00001xyz' }] })) {
      return new MockHttp()
        .on('https://lichess.org/api/user/maia1', json(200, { id: 'maia1', username: 'maia1', title: 'BOT' }))
        .on('https://lichess.org/api/challenge/maia1', json(200, { id: 'bot00001', status: 'created' }))
        .on('https://lichess.org/api/account/playing', () => playing())
        .on('https://lichess.org/api/board/', json(200, { ok: true }));
    }
    const lockedErr = /locked/i;

    it('a restart in the middle of the game resumes it, keeps analysis locked, and the end releases it for good', async () => {
      const db = await newDb();
      const secrets = new MemorySecretStore(); const clock = new FakeClock();
      const s1 = new MultiStream();
      const a = await boot(db, { signedIn: SCOPES, secrets, clock, http: lichess(), stream: s1 });
      await a.s.settings.update({ botSparring: true });
      await a.s.lichess.bot.challenge({ botUsername: 'maia1', initialSec: 600, incrementSec: 0, color: 'WHITE' });
      s1.last.onLine(gameFull());
      await a.s.lichess.bot.move('e2e4');
      a.H.dispose(); // the process dies here
      expect(s1.last.closed).toBe(true);
      expect(Number((await db.get<{ c: number }>("SELECT COUNT(*) c FROM audit_log WHERE event = 'LICHESS_BOT_GAME'"))!.c)).toBe(1);

      const s2 = new MultiStream();
      let gameOver = false;
      const b = await boot(db, { signedIn: SCOPES, secrets, clock, stream: s2,
        http: lichess(() => (gameOver ? json(200, { nowPlaying: [] }) : json(200, { nowPlaying: [{ gameId: 'bot00001', fullId: 'bot00001xyz' }] }))) });
      expect(s2.opens).toHaveLength(1);
      expect(s2.last.req.url).toBe('https://lichess.org/api/board/game/stream/bot00001');
      expect(await b.s.lichess.bot.current()).toMatchObject({ ongoing: true, lichessGameId: 'bot00001', botName: 'maia1' });
      expect((await b.s.lichess.bot.current())!.moves.map((m) => m.uci)).toEqual(['e2e4']);
      await expect(b.s.gameService.analysePosition(START)).rejects.toThrow(lockedErr);
      await expect(b.s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } })).rejects.toThrow(/bot game/i);

      s2.last.onLine(gameFull('e2e4 e7e5'));
      await flush();
      expect((await b.s.lichess.bot.current())!.moves.map((m) => m.uci)).toEqual(['e2e4', 'e7e5']);
      s2.last.onLine(JSON.stringify({ type: 'gameState', moves: 'e2e4 e7e5', wtime: 1, btime: 2, status: 'resign', winner: 'black' }));
      gameOver = true;
      await flush(); await flush();
      expect(await b.s.lichess.bot.current()).toMatchObject({ ongoing: false, result: '0-1' });
      expect(Number((await db.get<{ c: number }>("SELECT COUNT(*) c FROM games WHERE external_id = 'bot00001'"))!.c)).toBe(1);
      expect(Number((await db.get<{ c: number }>("SELECT COUNT(*) c FROM audit_log WHERE event = 'LICHESS_BOT_GAME_ENDED'"))!.c)).toBe(1);
      expect((await b.s.gameService.analysePosition(playUci(START, 'e2e4'))).length).toBeGreaterThan(0); // lock released

      const s3 = new MultiStream();
      await boot(db, { signedIn: SCOPES, secrets, clock, http: lichess(), stream: s3 });
      expect(s3.opens).toHaveLength(0); // an ended game is never resumed
    }, 60000);

    it('a stream drop shows "reconnecting", keeps the lock, resyncs from gameFull; unconfirmable keeps the lock; confirmed end finishes it', async () => {
      const db = await newDb();
      const clock = new FakeClock();
      let playing: 'yes' | 'down' | 'no' = 'yes';
      const http = lichess(() => (playing === 'down' ? json(503, {}) : playing === 'no' ? json(200, { nowPlaying: [] }) : json(200, { nowPlaying: [{ gameId: 'bot00001', fullId: 'bot00001zz' }] })));
      const s = new MultiStream();
      const a = await boot(db, { signedIn: SCOPES, clock, http, stream: s });
      await a.s.settings.update({ botSparring: true });
      await a.s.lichess.bot.challenge({ botUsername: 'maia1', initialSec: 600, incrementSec: 0, color: 'WHITE' });
      s.last.onLine(gameFull());
      s.last.fail();
      await flush();
      expect((await a.s.lichess.bot.current())!).toMatchObject({ ongoing: true, message: expect.stringMatching(/reconnecting/i) });
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(lockedErr);
      await expect(a.s.lichess.bot.move('e2e4')).rejects.toThrow(/Reconnecting/);

      playing = 'down';
      await clock.advance(1000);
      expect(s.opens).toHaveLength(1);
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(lockedErr); // cannot confirm → stays locked

      playing = 'yes';
      await clock.advance(5000);
      expect(s.opens).toHaveLength(2);
      s.last.onLine(gameFull('e2e4 e7e5'));
      expect((await a.s.lichess.bot.current())!.message).toBeUndefined();
      expect((await a.s.lichess.bot.current())!.moves).toHaveLength(2);

      s.last.fail();
      await flush();
      playing = 'no';
      await clock.advance(30_000);
      expect(s.opens).toHaveLength(3); // one last read of the final state
      s.last.onLine(gameFull('e2e4 e7e5 d1h5', 'mate', 'white'));
      await flush(); await flush();
      expect(await a.s.lichess.bot.current()).toMatchObject({ ongoing: false, result: '1-0' });
      expect((await a.s.gameService.analysePosition(playUci(START, 'e2e4'))).length).toBeGreaterThan(0);
    }, 60000);

    it('dispose closes the native streams through the injected hook', async () => {
      let closed = 0;
      const a = await boot(await newDb(), { closeStreams: () => { closed++; } });
      a.H.dispose();
      expect(closed).toBe(1);
    });
  });

  // ------------------------------------------------------------------------------------------------ H-10
  describe('H-10 reminders', () => {
    function fake() {
      const applied: Array<{ kinds: string[]; ask: boolean }> = [];
      const r: ReminderScheduler = { available: true, async apply(specs: ReminderSpec[], o) { applied.push({ kinds: specs.map((x) => x.kind), ask: !!o?.askPermission }); return { permission: 'granted', scheduled: specs.length }; }, async cancelAll() { /* */ } };
      return { r, applied };
    }
    it('start-up plans quietly (no permission prompt); a tournament and the weekly switch ask on the player action', async () => {
      const f = fake();
      const a = await boot(await newDb(), { reminders: f.r });
      await a.H.idle();
      expect(f.applied[0]).toEqual({ kinds: ['BACKUP_WEEKLY'], ask: false }); // A quiet reminder protects complete personal backups.
      await a.s.plans.setTournament('City Open', '2027-01-30');
      expect(f.applied.at(-1)).toEqual({ kinds: ['TOURNAMENT_WEEK', 'TOURNAMENT_EVE', 'TOURNAMENT_DAY', 'BACKUP_WEEKLY'], ask: true });
      const n = f.applied.length;
      await a.s.settings.update({ theme: 'dark' }); // unrelated settings do not touch notifications
      expect(f.applied).toHaveLength(n);
    });
  });

  // ------------------------------------------------------------------------------------------------ H-11
  describe('H-11 maintenance on start', () => {
    it('monthly re-calibration runs when due and Day-30 proposals are offered (and only written on accept)', async () => {
      const db = await newDb(async (d) => {
        await d.run("UPDATE player_profile SET calibrated_rating = 1600, calibrated_puzzle_rating = 1600, calibration_status = 'COMPLETE', baseline_started_at = '2026-10-01T00:00:00.000Z' WHERE id = 1");
        await d.run("INSERT INTO calibration_runs (id, run_type, result_rating, result_puzzle_rating, completed_at) VALUES ('c0', 'INITIAL', 1600, 1600, '2026-10-01T00:00:00.000Z')");
      });
      const a = await boot(db, { maintenanceOnStart: true });
      await a.H.idle();
      expect(Number((await db.get<{ c: number }>("SELECT COUNT(*) c FROM calibration_runs WHERE run_type = 'MONTHLY' AND completed_at IS NOT NULL"))!.c)).toBe(1);
      const pending = await a.H.extras.analytics.day30Proposals();
      expect(pending!.proposals).toHaveLength(10);
      expect(Number((await db.get<{ c: number }>("SELECT COUNT(*) c FROM kpi_targets WHERE set_by = 'DAY30_RECALIBRATION'"))!.c)).toBe(0);
      expect(await a.H.extras.analytics.acceptDay30({ acceptedIds: ['BO-01'] })).toHaveLength(1);
      expect(await a.H.extras.analytics.day30Proposals()).toBeNull();
      const again = await a.H.extras.analytics.maintenance();
      expect(again.monthly).toMatchObject({ ran: false, reason: 'NOT_DUE' });
    });

    it('does nothing on a brand-new install', async () => {
      const db = await newDb();
      const a = await boot(db, { maintenanceOnStart: true });
      await a.H.idle();
      expect(Number((await db.get<{ c: number }>('SELECT COUNT(*) c FROM calibration_runs'))!.c)).toBe(0);
      expect(await a.H.extras.analytics.day30Proposals()).toBeNull();
    });
  });

  // ------------------------------------------------------------------------------------------------ M-7
  describe('M-7 Novelty Lab as a background job', () => {
    it('a bad root is rejected up front and leaves no job behind (the paginated job itself is covered in noveltyJobs.test.ts)', async () => {
      const secrets = new MemorySecretStore(); await secrets.set('lichess_token', 'tok');
      const a = await boot(await newDb(), { secrets, signedIn: SCOPES });
      expect(a.H.extras.novelty.status().state).toBe('IDLE');
      a.H.extras.novelty.cancel(); // no-op while idle
      await expect(a.H.extras.novelty.start('not a position')).rejects.toThrow();
      expect(a.H.extras.novelty.status().state).toBe('IDLE');
    });

    it('is refused while a game is in progress (fair play) and while offline', async () => {
      const db = await newDb();
      const secrets = new MemorySecretStore(); await secrets.set('lichess_token', 'tok');
      const a = await boot(db, { secrets, signedIn: SCOPES });
      await a.s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 5 } });
      await expect(a.H.extras.novelty.start('C50')).rejects.toThrow(/locked/i);
      await expect(a.s.training.openings.noveltyScan('C50')).rejects.toThrow(/locked/i);
      const off = await boot(await newDb(), { connectivity: { isOnline: async () => false } });
      await expect(off.H.extras.novelty.start('C50')).rejects.toThrow(/needs internet/);
    });
  });
});
