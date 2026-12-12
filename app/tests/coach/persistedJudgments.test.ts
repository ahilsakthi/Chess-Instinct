import { AutopsiesRepo } from '../../src/data/repositories/autopsiesRepo';
import { MovesRepo } from '../../src/data/repositories/movesRepo';
import { due, submit } from '../../src/domain/journal';
import { PracticeService } from '../../src/domain/practice';
import { applyUci } from '../../src/domain/featureExtractor';
import { importPgn } from '../../src/lichess/gamesSync';
import { AnalysisPipeline } from '../../src/services/analysisPipeline';
import { CoachService } from '../../src/services/coachService';
import { GameService } from '../../src/services/gameService';
import { TrainingServices } from '../../src/services/trainingServices';
import type { AnalysisProvider, TablebasePort } from '../../src/shared/ports';
import type { PvLine } from '../../src/shared/types';
import { FakeEngine, FakeTime, fakeDrawRules, seqIds } from '../data/helpers';
import { freshDb } from '../shared/testDb';

const TABLEBASE_FEN = '4k3/8/8/2q5/3Q4/8/8/4K3 w - - 0 1';
const TABLEBASE_PLAYED = 'e1f1';
const TABLEBASE_AFTER = applyUci(TABLEBASE_FEN, TABLEBASE_PLAYED);
const SCHOLARS_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3';
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function score(uci: string, cp: number | null, multipv = 1, depth = 20, mate: number | null = null): PvLine {
  return { moves: [uci], cp, mate, depth, multipv };
}

function scripted(lineByFen: (fen: string) => PvLine[]): AnalysisProvider {
  return { async analyse(fen) { return { fen, lines: lineByFen(fen), depth: 20, engine: 'STOCKFISH_WASM' }; } };
}

const exactTablebase: TablebasePort = {
  async probe(fen) {
    return fen === TABLEBASE_FEN || fen === TABLEBASE_AFTER ? { wdl: 2, dtz: 1, bestMoves: [], category: 'win' } : null;
  },
};

const tablebaseAnalysis = scripted((fen) => fen === TABLEBASE_FEN
  ? [score('d4c5', 500), score(TABLEBASE_PLAYED, 495, 2)]
  : [score('c5d4', fen === TABLEBASE_AFTER ? 600 : 400)]);

async function analyseGame(fen: string, play: string, analysis: AnalysisProvider, tablebase?: TablebasePort) {
  const db = await freshDb();
  await db.run("INSERT INTO player_profile (id, display_name, reported_lichess_rapid) VALUES (1, 'Me', 1608)");
  const startsBlack = fen.split(' ')[1] === 'b';
  const pgn = `[Event "Coaching evidence"]\n[White "${startsBlack ? 'Opp' : 'Me'}"]\n[Black "${startsBlack ? 'Me' : 'Opp'}"]\n[Result "1/2-1/2"]\n[SetUp "1"]\n[FEN "${fen}"]\n\n${play} 1/2-1/2`;
  const gameId = (await importPgn(db, pgn, { playerName: 'Me' })).gameIds[0]!;
  const time = new FakeTime();
  const ids = seqIds('evidence');
  const coach = new CoachService({ analysis, db, ids, tablebase });
  const { journal } = new TrainingServices({ db, time, ids });
  const result = await new AnalysisPipeline({ db, analysis, coach, journal, budget: () => ({ depth: 20 }), time, ids, tablebase }).analyseGame(gameId);
  expect(result.outcome).toBe('DONE');
  const [move] = await new MovesRepo(db).listByGame(gameId);
  const autopsy = await new AutopsiesRepo(db).getByMoveId(move!.id);
  return { result, move, autopsy, db, gameId, time, ids, journal };
}

it('persists a proven loss as a blunder with an autopsy and journal entry despite a small score drop', async () => {
  const { result, move, autopsy } = await analyseGame(TABLEBASE_FEN, '1. Kf1', tablebaseAnalysis, exactTablebase);
  expect(move).toMatchObject({ mistakeTier: 'BLUNDER', isNearEqual: false });
  expect(move!.winProbDrop).toBeLessThan(7);
  expect(autopsy?.factSheet).toMatchObject({ error_tier: 'BLUNDER', is_near_equal: false, refutation_line_san: ['Qxd4'] });
  expect(result).toMatchObject({ autopsies: 1, journalItems: 1 });
});

it('persists the losing mate from the committed position over the earlier close centipawn estimate', async () => {
  const analysis = scripted((fen) => fen === SCHOLARS_FEN
    ? [score('g7g6', 20), score('g8f6', 18, 2)] : [score('h5f7', null, 1, 20, 1)]);
  const { result, move, autopsy } = await analyseGame(SCHOLARS_FEN, '3... Nf6', analysis);
  expect(move).toMatchObject({ mistakeTier: 'BLUNDER', isNearEqual: false, evalAfterCp: -1000 });
  expect(autopsy?.factSheet).toMatchObject({ error_tier: 'BLUNDER', is_near_equal: false, refutation_line_san: ['Qxf7#'] });
  expect(result).toMatchObject({ autopsies: 1, journalItems: 1 });
});

it.each([19, 20])('labels a close alternative only at the agreed comparison depth, second line depth %s', async (depth) => {
  const analysis = scripted((fen) => fen === START
    ? [score('e2e4', 30), score('d2d4', 29, 2, depth)] : [score('d7d5', -29)]);
  const { result, move, autopsy } = await analyseGame(START, '1. d4', analysis);
  expect(move).toMatchObject({ mistakeTier: 'BEST', isNearEqual: depth === 20 });
  expect(result.journalItems).toBe(0);
  if (depth === 19) expect(autopsy).toBeNull();
  else {
    expect(autopsy?.factSheet).toMatchObject({ is_near_equal: true, best_move_san: 'e4', alternative_moves_san: ['d4'] });
    expect(autopsy?.rendered.layer2_positional_cause).toContain('judgment call');
  }
});

it.each([true, false])('replaces stale explanations when retrying a game, attempted %s', async (attempted) => {
  const close = scripted((fen) => fen === START
    ? [score('e2e4', 30), score('d2d4', 29, 2)] : [score('d7d5', -29)]);
  const losing = scripted((fen) => fen === START
    ? [score('e2e4', 30), score('d2d4', -600, 2)] : [score('d7d5', 600)]);
  const { db, gameId, ids, time, journal, move, result } = await analyseGame(START, '1. d4', losing);
  expect(result.journalItems).toBe(1);
  const practice = new PracticeService({ db, ids, time });
  time.advance(86400000 * 2);
  const [original] = await due(db, time);
  if (attempted) await submit(db, ids, time, original!.id, ['e2e4']);
  time.advance(86400000 * 7);
  const rerun = async (analysis: AnalysisProvider) => {
    await db.run("UPDATE games SET analysis_status='PENDING' WHERE id=?", [gameId]);
    const coach = new CoachService({ analysis, db, ids });
    const report = await new AnalysisPipeline({ db, analysis, coach, journal, budget: () => ({ depth: 20 }), time, ids }).analyseGame(gameId);
    expect(report.outcome).toBe('DONE');
    return new AutopsiesRepo(db).getByMoveId(move!.id);
  };
  expect((await rerun(close))?.factSheet).toMatchObject({ is_near_equal: true, alternative_moves_san: ['d4'] });
  expect(await db.all('SELECT id FROM mistake_journal')).toHaveLength(attempted ? 1 : 0);
  expect(await due(db, time)).toHaveLength(0);
  expect(await practice.mistakes()).toHaveLength(0);
  if (attempted) await expect(submit(db, ids, time, original!.id, ['e2e4'])).rejects.toThrow();
  const mistake = await rerun(scripted((fen) => fen === START
    ? [score('g1f3', 30), score('d2d4', -600, 2)] : [score('d7d5', 600)]));
  expect(await practice.mistakes()).toHaveLength(1);
  if (attempted) {
    expect(await due(db, time)).toMatchObject([{ id: original!.id, best_line_uci: '["g1f3"]', consecutive_clean_solves: 1 }]);
    expect(await db.all('SELECT journal_id FROM journal_attempts')).toEqual([{ journal_id: original!.id }]);
  }
  expect(mistake?.factSheet).toMatchObject({ is_near_equal: false, error_tier: 'BLUNDER' });
  expect(await db.all('SELECT autopsy_id FROM mistake_journal')).toEqual([{ autopsy_id: mistake!.id }]);
});

it('shows both moves without a live hold when the top choice was played', async () => {
  const db = await freshDb();
  const time = new FakeTime();
  const engine = new FakeEngine(time);
  engine.script = ['d7d5'];
  const analysis = scripted((fen) => fen === START
    ? [score('e2e4', 30), score('d2d4', 29, 2)] : [score('d7d5', -30)]);
  const service = new GameService({ db, time, ids: seqIds('live-choice'), engine, drawRules: fakeDrawRules(), coach: new CoachService({ analysis }) });
  const { game } = await service.createGame({ mode: 'COACHING', playerColor: 'WHITE',
    startingFen: START, engineProfile: 'LADDER_CLUB_PLUS', timeControl: { initialSec: 60, incrementSec: 0 } });
  const feedback = await service.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'first' });
  const retry = await service.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'first' });
  expect(retry).toMatchObject({ coachingHold: false, autopsy: { factSheet: { alternative_moves_san: ['d4'] } } });
  expect(feedback).toMatchObject({ coachingHold: false, autopsy: { factSheet: {
    is_near_equal: true, best_move_san: 'e4', alternative_moves_san: ['d4'],
  } } });
});

it('pauses Coaching Mode for the proven blunder, persists its small score drop and resumes from the committed game', async () => {
  const db = await freshDb();
  const time = new FakeTime();
  const ids = seqIds('live-evidence');
  const engine = new FakeEngine(time);
  engine.script = ['c5d4'];
  const coach = new CoachService({ analysis: tablebaseAnalysis, tablebase: exactTablebase });
  const service = new GameService({ db, time, ids, engine, drawRules: fakeDrawRules(), coach });
  const { game } = await service.createGame({ mode: 'COACHING', playerColor: 'WHITE',
    startingFen: TABLEBASE_FEN, engineProfile: 'LADDER_CLUB_PLUS', timeControl: { initialSec: 60, incrementSec: 0 } });
  const feedback = await service.commitMove({ gameId: game.gameId, uci: TABLEBASE_PLAYED, clientMoveId: 'first' });
  if (feedback.mode !== 'COACHING') throw new Error('expected coaching result');
  expect(feedback.coachingHold).toBe(true);
  expect(feedback.clock.runningSince).toBeNull();
  expect(feedback.autopsy?.factSheet).toMatchObject({ error_tier: 'BLUNDER', is_near_equal: false });
  expect(feedback.autopsy!.factSheet.win_prob_drop).toBeLessThan(7);
  await service.resumeAfterCoaching(game.gameId);
  const resumed = await service.getActiveGame();
  expect(resumed).toMatchObject({ paused: false, fen: applyUci(TABLEBASE_AFTER, 'c5d4') });
  const moves = await new MovesRepo(db).listByGame(game.gameId);
  expect(moves.map(({ uci }) => uci)).toEqual([TABLEBASE_PLAYED, 'c5d4']);
});
