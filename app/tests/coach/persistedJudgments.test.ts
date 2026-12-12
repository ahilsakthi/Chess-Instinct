import { AutopsiesRepo } from '../../src/data/repositories/autopsiesRepo';
import { MovesRepo } from '../../src/data/repositories/movesRepo';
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
  return { result, move, autopsy };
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
  const { move, autopsy } = await analyseGame(START, '1. d4', analysis);
  expect(move).toMatchObject({ mistakeTier: 'BEST', isNearEqual: depth === 20 });
  expect(autopsy).toBeNull();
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
