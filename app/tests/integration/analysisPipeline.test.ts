// Post-game analysis pipeline with the real Node Stockfish engine at small depth (BRD §5.1, §3.1, §3.4, §3.5).
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { CoachService } from '../../src/services/coachService';
import { TrainingServices } from '../../src/services/trainingServices';
import { AnalysisPipeline, timeFlagKind, type CloudEvalPort } from '../../src/services/analysisPipeline';
import { PracticeService } from '../../src/domain/practice';
import { uciLineToSan } from '../../src/domain/featureExtractor';
import { importPgn } from '../../src/lichess/gamesSync';
import { exportGamePgn } from '../../src/lichess/pgnExport';
import { GamesRepo } from '../../src/data/repositories/gamesRepo';
import { firstLegal } from '../data/helpers';
import type { AnalysisResult, UciEngine } from '../../src/shared/types';
import type { AnalysisProvider } from '../../src/shared/ports';
import type { Db } from '../../src/shared/platform';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from '../data/helpers';

// 3...Nf6?? allows 4.Qxf7#. The player is Black.
const SCHOLAR = `[Event "Club"]
[White "Opp"]
[Black "Me"]
[Result "1-0"]
[TimeControl "900+10"]

1. e4 { [%clk 0:15:00] } e5 { [%clk 0:14:55] } 2. Qh5 { [%clk 0:14:50] } Nc6 { [%clk 0:14:40] } 3. Bc4 { [%clk 0:14:45] } Nf6 { [%clk 0:14:38] } 4. Qxf7# 1-0`;

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

async function scriptedJournal(pv: string[], saveExisting = false) {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('journal-pipeline');
  const imported = await importPgn(db, '[White "Me"]\n[Black "Opp"]\n[Result "0-1"]\n\n1. g4 0-1', { playerName: 'Me' });
  const gameId = imported.gameIds[0]!;
  const training = new TrainingServices({ db, time, ids });
  const move = await db.get<{ id: string; fen_before: string }>('SELECT id, fen_before FROM game_moves WHERE game_id = ?', [gameId]);
  if (saveExisting) {
    await training.journal.createFromMove({ sourceGameMoveId: move!.id, fen: move!.fen_before,
      playerColor: 'WHITE', tier: 'BLUNDER', bestLineUci: ['d2d4'] });
  }
  const analysis: AnalysisProvider = { async analyse(fen, limits) {
    const depth = limits.depth ?? 8;
    return { fen, depth, engine: 'STOCKFISH_WASM', lines: [
      { moves: fen === START ? pv : [firstLegal(fen)], cp: fen === START ? 150 : 600, mate: null, depth, multipv: 1 },
    ] };
  } };
  const coach = new CoachService({ analysis, depth: 8, db, ids });
  const pipeline = new AnalysisPipeline({ db, analysis, coach, journal: training.journal, budget: () => ({ depth: 8 }), time, ids });
  const report = await pipeline.onGameCompleted(gameId);
  const rows = await db.all<{ best_line_uci: string }>('SELECT best_line_uci FROM mistake_journal');
  await db.close();
  return { report, lines: rows.map((row) => JSON.parse(row.best_line_uci) as string[]) };
}

it.each([
  { description: 'stops before an invalid continuation', pv: ['e2e4', 'e7e5', 'e2e3'], expected: [['e2e4']], outcome: 'DONE' },
  { description: 'stops before a reply with no second player decision', pv: ['e2e4', 'e7e5'], expected: [['e2e4']], outcome: 'DONE' },
  { description: 'fails without saving when the PV has no legal first move', pv: ['e2e5'], expected: [], outcome: 'FAILED' },
])('$description when capturing a journal line', async ({ pv, expected, outcome }) => {
  const { report, lines } = await scriptedJournal(pv);
  expect(report.outcome, report.error).toBe(outcome);
  expect(lines).toEqual(expected);
});

it('preserves an existing journal solution for the same recorded move', async () => {
  const { report, lines } = await scriptedJournal(['e2e4', 'e7e5', 'g1f3'], true);
  expect(report.outcome, report.error).toBe('DONE');
  expect(lines).toEqual([['d2d4']]);
});

it('retains repetition history and grades an automatic fivefold draw at zero', async () => {
  const db = await freshDb();
  const startingFen = '7k/8/8/8/8/8/3Q4/K7 b - - 0 1';
  const game = `[SetUp "1"]\n[FEN "${startingFen}"]\n[White "Me"]\n[Black "Opponent"]\n[Result "1/2-1/2"]\n\n1... Kg8 2. Kb1 Kh8 3. Ka1 Kg8 4. Kb1 Kh8 5. Ka1 Kg8 6. Kb1 Kh8 7. Ka1 Kg8 8. Kb1 Kh8 9. Ka1 1/2-1/2`;
  const imported = await importPgn(db, game, { playerColor: 'WHITE' });
  expect(imported.gameIds).toHaveLength(1);
  const gameId = imported.gameIds[0]!;
  const searched: string[] = [];
  const analysis: import('../../src/shared/ports').AnalysisProvider = { async analyse(fen, limits) {
    if (limits.history) expect(limits.history.startingFen).toBe(startingFen);
    searched.push(fen);
    const white = fen.split(' ')[1] === 'w';
    const cp = white ? 300 : -300;
    const depth = limits.depth ?? 8;
    return { fen, depth, engine: 'STOCKFISH_WASM', lines: [{ moves: [white ? 'd2d4' : firstLegal(fen)], cp, mate: null, depth, multipv: 1 }] };
  } };
  const coach = new CoachService({ analysis, db, ids: seqIds('history-coach') });
  const autopsy = vi.spyOn(coach, 'autopsy');
  const pipeline = new AnalysisPipeline({ db, analysis, coach, journal: { createFromMove: async () => null } });
  const report = await pipeline.onGameCompleted(gameId);
  expect(report, report.error).toMatchObject({ outcome: 'DONE', autopsies: 1 });
  const final = await db.get<{ fen_after: string; eval_after_cp: number; mistake_tier: string }>('SELECT fen_after,eval_after_cp,mistake_tier FROM game_moves WHERE game_id=? ORDER BY ply DESC LIMIT 1', [gameId]);
  expect(final).toMatchObject({ eval_after_cp: 0, mistake_tier: 'BLUNDER' });
  expect(searched).not.toContain(final?.fen_after);
  expect(autopsy).toHaveBeenLastCalledWith(expect.objectContaining({ history: { startingFen, moves: Array.from({ length: 15 }, (_, i) => ['h8g8', 'a1b1', 'g8h8', 'b1a1'][i % 4]) } }));
  await db.close();
});

function build(db: Db, eng: UciEngine, cloud?: CloudEvalPort | null) {
  const time = new FakeTime();
  const ids = seqIds('p');
  const coach = new CoachService({ analysis: eng, depth: 8, db, ids });
  const training = new TrainingServices({ db, time, ids });
  return new AnalysisPipeline({
    db, analysis: eng, coach, journal: training.journal, debrief: training.openings, budget: () => ({ depth: 8 }),
    cloud: cloud ?? null, isOnline: async () => !!cloud, time, ids,
  });
}

describe('AnalysisPipeline (Node engine, depth 8)', () => {
  let eng: UciEngine;
  beforeAll(async () => { eng = await createNodeEngine(); }, 60000);
  afterAll(async () => { await eng.quit(); });

  it('imported OTB game: evals (mover perspective), tiers, autopsy + journal for the blunder, status transitions, PGN [%eval] in White view', async () => {
    const db = await freshDb();
    await db.run("INSERT INTO player_profile (id, display_name, reported_lichess_rapid) VALUES (1, 'Me', 1608)");
    const imp = await importPgn(db, SCHOLAR, { playerName: 'Me' });
    expect(imp.gameIds).toHaveLength(1);
    const gameId = imp.gameIds[0]!;
    expect((await new GamesRepo(db).getById(gameId))!.analysisStatus).toBe('PENDING');

    const reports = await build(db, eng).analysePending();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ gameId, outcome: 'DONE', autopsies: 1, journalItems: 1 });

    const g = (await new GamesRepo(db).getById(gameId))!;
    expect(g.analysisStatus).toBe('DONE');
    expect(g.evalAtMove15).toBeNull(); // game shorter than 15 moves
    const moves = await db.all<{ ply: number; side: string; san: string; eval_before_cp: number; eval_after_cp: number; mistake_tier: string; win_prob_drop: number; best_move_uci: string; phase: string; complexity_index: number | null }>(
      'SELECT ply, side, san, eval_before_cp, eval_after_cp, mistake_tier, win_prob_drop, best_move_uci, phase, complexity_index FROM game_moves WHERE game_id = ? ORDER BY ply', [gameId]);
    const nf6 = moves.find((m) => m.san === 'Nf6')!;
    expect(nf6.side).toBe('BLACK');
    expect(nf6.mistake_tier).toBe('BLUNDER');
    expect(nf6.win_prob_drop).toBeGreaterThanOrEqual(22);
    expect(nf6.eval_after_cp).toBe(-1000);          // MOVER (Black) is getting mated
    expect(nf6.eval_before_cp).toBeGreaterThan(-300); // Black was fine before (mover's view)
    expect(nf6.best_move_uci).not.toBe('g8f6');
    expect(nf6.phase).toBe('OPENING');
    const mate = moves.find((m) => m.san === 'Qxf7#')!;
    expect(mate.eval_after_cp).toBe(1000);            // MOVER (White) mates
    expect(moves.every((m) => m.complexity_index === null || (m.complexity_index >= 0 && m.complexity_index <= 100))).toBe(true);

    const aut = await db.all<{ id: string; fact_sheet: string }>('SELECT id, fact_sheet FROM coaching_autopsies');
    const mistakes = aut.filter((a) => !JSON.parse(a.fact_sheet).is_near_equal);
    expect(mistakes).toHaveLength(1);
    expect(aut.some((a) => JSON.parse(a.fact_sheet).is_near_equal)).toBe(true);
    const journal = await db.all<{ mistake_tier: string; player_color: string; autopsy_id: string | null; best_line_uci: string; fen: string; srs_next_review_at: string }>('SELECT * FROM mistake_journal');
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ mistake_tier: 'BLUNDER', player_color: 'BLACK' });
    expect(journal[0]!.autopsy_id).toBe(mistakes[0]!.id);
    const saved = journal[0]!, line = JSON.parse(saved.best_line_uci) as string[];
    expect(line).toHaveLength(3);
    expect(line[0]).toBe(nf6.best_move_uci);
    expect(uciLineToSan(saved.fen, line)).toHaveLength(3);
    const practice = new PracticeService({ db, time: new FakeTime(Date.parse(saved.srs_next_review_at) + 1), ids: seqIds('journal-practice') });
    const puzzle = await practice.next({ sourceGameId: gameId, mistakesOnly: true, dueOnly: true });
    expect(puzzle?.moveCount).toBe(2);
    expect(await practice.reply(puzzle!.id, [line[0]!])).toEqual({ replyUci: line[1], done: false });
    expect(await practice.reply(puzzle!.id, line)).toEqual({ replyUci: null, done: true });
    expect(await practice.submit(puzzle!.id, line)).toMatchObject({ correct: true });
    expect(await db.get('SELECT consecutive_clean_solves FROM mistake_journal')).toEqual({ consecutive_clean_solves: 1 });

    // Opening debrief ran (no repertoire → NONE / null exit).
    const deb = await db.get<{ repertoire_exit_by: string | null }>('SELECT repertoire_exit_by FROM games WHERE id = ?', [gameId]);
    expect(deb!.repertoire_exit_by === null || ['PLAYER', 'OPPONENT', 'NONE'].includes(deb!.repertoire_exit_by)).toBe(true);

    // PGN export converts the mover-perspective eval to White's view: after 3...Nf6 White is winning (+10.0).
    const pgn = await exportGamePgn(db, gameId);
    expect(pgn).toMatch(/Nf6 \$4 \{[^}]*\[%eval 10\.00/);

    // Idempotent: a second run is skipped (DONE).
    expect(await build(db, eng).analysePending()).toEqual([]);
  }, 120000);

  it('uses Lichess cloud eval first when online and yields to a live game', async () => {
    const db = await freshDb();
    const imp = await importPgn(db, SCHOLAR, { playerColor: 'BLACK' });
    const gameId = imp.gameIds[0]!;
    const asked: string[] = [];
    const cloud: CloudEvalPort = {
      async evaluate(fen): Promise<AnalysisResult | null> {
        asked.push(fen);
        if (fen !== START) return null; // not in the cloud → on-device engine
        return { fen, depth: 40, engine: 'LICHESS_CLOUD', lines: [
          { moves: ['e2e4'], cp: 30, mate: null, depth: 40, multipv: 1 }, { moves: ['d2d4'], cp: 25, mate: null, depth: 40, multipv: 2 }] };
      },
    };
    const rep = await build(db, eng, cloud).onGameCompleted(gameId);
    expect(rep.outcome).toBe('DONE');
    expect(rep.cloudPositions).toBe(1);
    expect(asked.length).toBeGreaterThan(1);
    const e4 = await db.get<{ eval_before_cp: number }>('SELECT eval_before_cp FROM game_moves WHERE game_id = ? AND ply = 1', [gameId]);
    expect(e4!.eval_before_cp).toBe(30);

    // A live game makes the pipeline yield and leave the imported game PENDING.
    const db2 = await freshDb();
    const g2 = (await importPgn(db2, SCHOLAR, { playerColor: 'BLACK' })).gameIds[0]!;
    await db2.run(`INSERT INTO games (id, source, player_color, opponent_name, time_control_initial_sec, time_control_increment_sec,
      starting_fen, current_fen, white_clock_ms, black_clock_ms, status, result, started_at)
      VALUES ('live', 'IN_APP_SPARRING', 'WHITE', 'x', 60, 0, ?, ?, 60000, 60000, 'ACTIVE', '*', '2026-11-21T00:00:00Z')`, [START, START]);
    const r2 = await build(db2, eng).onGameCompleted(g2);
    expect(r2.outcome).toBe('YIELDED');
    expect((await new GamesRepo(db2).getById(g2))!.analysisStatus).toBe('PENDING');
  }, 120000);

  it('time-flag kind: 90+30 classical, 15+10 rapid, 3+2 other', () => {
    expect(timeFlagKind({ initialSec: 5400, incrementSec: 30 })).toBe('CLASSICAL');
    expect(timeFlagKind({ initialSec: 900, incrementSec: 10 })).toBe('RAPID');
    expect(timeFlagKind({ initialSec: 180, incrementSec: 2 })).toBe('OTHER');
  });
});
