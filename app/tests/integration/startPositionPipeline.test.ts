// Audit M1: "move 15" numbers are written only for games from the standard start; KPI queries, the radar, the stamina buckets and
// the PGN export treat set-up starts correctly.
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { CoachService } from '../../src/services/coachService';
import { TrainingServices } from '../../src/services/trainingServices';
import { AnalysisPipeline } from '../../src/services/analysisPipeline';
import { importPgn } from '../../src/lichess/gamesSync';
import { exportGamePgn } from '../../src/lichess/pgnExport';
import { GamesRepo } from '../../src/data/repositories/gamesRepo';
import { computeKpis } from '../../src/domain/readinessEngine';
import { STANDARD_START_FEN, STANDARD_START_SQL, fullMoveNumberAtPly, isMiddlegameWindowBlunder, isStandardStart } from '../../src/domain/startPosition';
import type { UciEngine } from '../../src/shared/types';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from '../data/helpers';
import { insertGame } from '../training/helpers';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { createRealServices } from '../../src/integration/realServices';
import { MemorySecretStore } from '../data/helpers';
import { MockHttp } from '../lichess/helpers';

const SANS = ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7', 'Re1', 'b5', 'Bb3', 'd6', 'c3', 'O-O', 'h3', 'Nb8', 'd4', 'Nbd7',
  'Nbd2', 'Bb7', 'Bc2', 'Re8', 'Nf1', 'Bf8', 'Ng3', 'g6', 'Bg5', 'h6', 'Bd2', 'Bg7'];
const SETUP_START_FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 7';
const pgn = (fromSetup = false) => {
  const body = SANS.map((s, i) => {
    if (fromSetup && i === 0) return '';
    const secs = 900 - Math.floor(i / 2) * 10;
    const fullMove = Math.floor(i / 2) + (fromSetup ? 7 : 1);
    const prefix = i % 2 === 0 ? `${fullMove}. ` : '';
    const clock = `0:${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`;
    return `${fromSetup && i === 1 ? `${fullMove}... ` : prefix}${s} { [%clk ${clock}] }`;
  }).filter(Boolean).join(' ');
  const setupTags = fromSetup ? `\n[SetUp "1"]\n[FEN "${SETUP_START_FEN}"]` : '';
  return `[Event "Club"]\n[White "Me"]\n[Black "Opp"]\n[Result "1/2-1/2"]\n[TimeControl "900+10"]${setupTags}\n\n${body} 1/2-1/2`;
};

describe('standard-start helpers', () => {
  it('isStandardStart ignores the move counters only', () => {
    expect(isStandardStart(STANDARD_START_FEN)).toBe(true);
    expect(isStandardStart('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -')).toBe(true);
    expect(isStandardStart('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1')).toBe(false);
    expect(isStandardStart('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w Kkq - 0 1')).toBe(false);
    expect(isStandardStart('8/8/8/4k3/8/8/8/4K2Q w - - 0 1')).toBe(false);
    expect(isStandardStart(null)).toBe(false);
  });
  it('is case-sensitive: the colour-flipped placement and upper-cased fields are not the standard start', async () => {
    const flipped = 'RNBQKBNR/PPPPPPPP/8/8/8/8/pppppppp/rnbqkbnr w KQkq - 0 1';
    const variants = [flipped, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR W KQkq - 0 1', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w kqKQ - 0 1',
      'RNBQKBNR/PPPPPPPP/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -x 0 1'];
    const db = await freshDb();
    await insertGame(db, { id: 'std', completedAt: '2026-11-20T00:00:00Z' });
    await insertGame(db, { id: 'nocounters', completedAt: '2026-11-20T00:00:00Z' });
    await db.run("UPDATE games SET starting_fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -' WHERE id = 'nocounters'");
    for (const [i, f] of variants.entries()) {
      expect(isStandardStart(f)).toBe(false);
      await insertGame(db, { id: `v${i}`, completedAt: '2026-11-20T00:00:00Z' });
      await db.run('UPDATE games SET starting_fen = ? WHERE id = ?', [f, `v${i}`]);
    }
    const ids = (await db.all<{ id: string }>(`SELECT id FROM games WHERE ${STANDARD_START_SQL()} ORDER BY id`)).map((r) => r.id);
    expect(ids).toEqual(['nocounters', 'std']);
  });
  it('fullMoveNumberAtPly numbers from the game\'s own start (white or black to move, any fullmove)', () => {
    expect(fullMoveNumberAtPly(STANDARD_START_FEN, 1)).toBe(1);
    expect(fullMoveNumberAtPly(STANDARD_START_FEN, 2)).toBe(1);
    expect(fullMoveNumberAtPly(STANDARD_START_FEN, 3)).toBe(2);
    const wFen = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 4 12';
    expect([1, 2, 3].map((p) => fullMoveNumberAtPly(wFen, p))).toEqual([12, 12, 13]);
    const bFen = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 4 12';
    expect([1, 2, 3, 4].map((p) => fullMoveNumberAtPly(bFen, p))).toEqual([12, 13, 13, 14]);
  });
  it('the SQL fragment agrees with the helper', async () => {
    const db = await freshDb();
    await insertGame(db, { id: 'std', completedAt: '2026-11-20T00:00:00Z' });
    await insertGame(db, { id: 'fen', completedAt: '2026-11-20T00:00:00Z' });
    await db.run("UPDATE games SET starting_fen = '8/8/8/4k3/8/8/8/4K2Q w - - 0 1' WHERE id = 'fen'");
    expect((await db.all<{ id: string }>(`SELECT id FROM games g WHERE ${STANDARD_START_SQL('g')}`)).map((r) => r.id)).toEqual(['std']);
    expect((await db.all<{ id: string }>(`SELECT id FROM games WHERE ${STANDARD_START_SQL()}`)).map((r) => r.id)).toEqual(['std']);
  });
});

describe('BO-03 counts middlegame blunders in Moves 13-35 only', () => {
  const fen = (n: number) => `r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P4/2PBPN2/PP1N1PPP/R1BQ1RK1 w - - 0 ${n}`;
  it('window edges and phase/tier', () => {
    expect([12, 13, 35, 36, 40].map((n) => isMiddlegameWindowBlunder('MIDDLEGAME', 'BLUNDER', fen(n)))).toEqual([false, true, true, false, false]);
    expect(isMiddlegameWindowBlunder('ENDGAME', 'BLUNDER', fen(20))).toBe(false);
    expect(isMiddlegameWindowBlunder('MIDDLEGAME', 'MISTAKE', fen(20))).toBe(false);
    expect(isMiddlegameWindowBlunder('MIDDLEGAME', 'BLUNDER', 'not a fen')).toBe(false);
  });
});

describe('KPIs exclude set-up starts (BO-02, BO-03, BO-06)', () => {
  it('only the standard-start game counts', async () => {
    const db = await freshDb();
    const at = '2026-11-20T00:00:00.000Z';
    await insertGame(db, { id: 'std', source: 'OTB_PGN_UPLOAD', completedAt: at, eval15: 0.2, clock15: 70, middlegameBlunders: 2 });
    await insertGame(db, { id: 'setup', source: 'OTB_PGN_UPLOAD', completedAt: at, eval15: -3, clock15: 10, middlegameBlunders: 9 });
    await db.run("UPDATE games SET starting_fen = '8/8/8/4k3/8/8/8/4K2Q w - - 0 1' WHERE id = 'setup'");
    for (const g of ['std', 'setup']) await db.run("INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san, time_flag) VALUES (?, ?, 1, 'WHITE', 'x', 'y', 'e2e4', 'e4', 'IMPULSIVE_BLITZ')", [`m-${g}`, g]);
    const k = Object.fromEntries((await computeKpis(db, { fromIso: '2026-11-01T00:00:00Z', toIso: '2026-12-01T00:00:00Z' })).map((x) => [x.kpiId, x]));
    expect(k['BO-02']).toMatchObject({ value: 100, sampleSize: 1 });
    expect(k['BO-03']).toMatchObject({ value: 2, sampleSize: 1 });
    expect(k['BO-06']).toMatchObject({ value: 1, sampleSize: 1 });
  });
});

describe('pipeline writes move-15 numbers only from the standard start; PGN export numbers FEN starts', () => {
  let eng: UciEngine;
  beforeAll(async () => { eng = await createNodeEngine(); }, 60000);
  afterAll(async () => { await eng.quit(); });
  const build = (db: Awaited<ReturnType<typeof freshDb>>) => {
    const time = new FakeTime(); const ids = seqIds('s');
    const coach = new CoachService({ analysis: eng, depth: 2, db, ids });
    const training = new TrainingServices({ db, time, ids });
    return new AnalysisPipeline({ db, analysis: eng, coach, journal: training.journal, budget: () => ({ depth: 2 }), cloud: null, time, ids });
  };

  it('standard start: eval and clock reserve at move 15 are written; a set-up start leaves them empty', async () => {
    const db = await freshDb();
    await db.run("INSERT INTO player_profile (id, display_name, reported_lichess_rapid) VALUES (1, 'Me', 1608)");
    const a = (await importPgn(db, pgn(), { playerName: 'Me' })).gameIds[0]!;
    const rep = await build(db).analyseGame(a);
    expect(rep.outcome).toBe('DONE');
    const ga = (await new GamesRepo(db).getById(a))!;
    expect(ga.evalAtMove15).not.toBeNull();
    expect(ga.clockReservePctMove15).not.toBeNull();

    // Replay the same continuation from a legal black-to-move position at move seven.
    const db2 = await freshDb();
    await db2.run("INSERT INTO player_profile (id, display_name, reported_lichess_rapid) VALUES (1, 'Me', 1608)");
    const b = (await importPgn(db2, pgn(true), { playerName: 'Me' })).gameIds[0]!;
    const setupReport = await build(db2).analyseGame(b);
    expect(setupReport.outcome, setupReport.error).toBe('DONE');
    const gb = (await new GamesRepo(db2).getById(b))!;
    expect(gb.startingFen).toBe(SETUP_START_FEN);
    expect(gb.evalAtMove15).toBeNull();
    expect(gb.clockReservePctMove15).toBeNull();
  }, 120000);

  it('PGN export: FEN header only for a real set-up start, root-cause labels numbered from the game\'s own fullmove', async () => {
    const db = await freshDb();
    await db.run("INSERT INTO player_profile (id, display_name, reported_lichess_rapid) VALUES (1, 'Me', 1608)");
    const id = (await importPgn(db, pgn(), { playerName: 'Me' })).gameIds[0]!;
    expect(await exportGamePgn(db, id)).not.toContain('[FEN');
    await db.run("UPDATE games SET starting_fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -' WHERE id = ?", [id]);
    expect(await exportGamePgn(db, id)).not.toContain('[FEN'); // standard start without move counters
    // a black-to-move start at move 12: the root-cause note names the terminal move by its real number
    await db.run("UPDATE games SET starting_fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 12' WHERE id = ?", [id]);
    await db.run("UPDATE game_moves SET is_root_cause = 1, linked_terminal_move_id = (SELECT id FROM game_moves WHERE game_id = ? AND ply = 2) WHERE game_id = ? AND ply = 1", [id, id]);
    const out = await exportGamePgn(db, id);
    expect(out).toContain('[FEN "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 12"]');
    expect(out).toContain('the problem that decided 13...e5 started here'); // ply 2 of a start at move 12 with black to move is move 13 (label numbering follows the game's own FEN)
  }, 60000);
});

describe('War Room: radar and stamina buckets use standard-start games only', () => {
  it('a set-up start contributes to neither the Opening Vulnerability Radar nor the stamina buckets', async () => {
    const eng = await createNodeEngine();
    try {
      const db = await freshDb();
      const at = '2026-11-20T00:00:00.000Z';
      await insertGame(db, { id: 'std', source: 'OTB_PGN_UPLOAD', completedAt: at, eval15: 0.5, clock15: 70 });
      await insertGame(db, { id: 'setup', source: 'OTB_PGN_UPLOAD', completedAt: at, eval15: -4, clock15: 70 });
      await db.run("UPDATE games SET starting_fen = '8/8/8/4k3/8/8/8/4K2Q w - - 0 1', eco_code = 'B01' WHERE id = 'setup'");
      await db.run("UPDATE games SET eco_code = 'C50' WHERE id = 'std'");
      await db.run("UPDATE games SET started_at = '2026-11-20T00:00:00.000Z'");
      for (const [g, ply] of [['std', 1], ['setup', 61]] as const) {
        await db.run("INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san, win_prob_drop, phase) VALUES (?, ?, ?, 'WHITE', 'x', 'y', 'e2e4', 'e4', 0, 'OPENING')", [`m-${g}`, g, ply]);
      }
      const secrets = new MemorySecretStore();
      const H = await createRealServices({
        db, engine: new EngineBridge({ wasm: async () => eng }), secrets, http: new MockHttp(), connectivity: { isOnline: async () => false },
        openBytes: (b) => openSqlJsDb(b), timers: { setInterval: () => 1, clearInterval: () => undefined }, analyseOnStart: false, maintenanceOnStart: false,
        time: { nowMs: () => Date.parse('2026-11-21T12:00:00Z'), nowIso: () => '2026-11-21T12:00:00.000Z' }, ids: seqIds('w'),
      });
      const w = await H.services.analytics.warRoom(30);
      expect(w.openingRadar.map((r) => r.eco)).toEqual(['C50']);
      expect(w.stamina.map((x) => x.moveBucket)).toEqual(['1–10']);
      H.dispose();
    } finally { await eng.quit(); }
  }, 60000);
});
