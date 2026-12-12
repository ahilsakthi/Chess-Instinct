import type { Db } from '../shared/platform';
import type { ClockPressurePosition, Color, MistakeTier } from '../shared/types';
import { evaluateDrawState, keyOf, positionFromFen } from './drawRules';
import { currentRating } from './calibration';
import { getExercise, gradeExercise, listExercises, type Exercise } from './middlegame';
import { playUci } from './srsScheduler';

const MINUTE_MS = 60_000;
const POSITION_LIMIT = 10;

export function isUnderClockMinute(ms: number | null | undefined): ms is number {
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0 && ms < MINUTE_MS;
}

export function isClockMistake(ms: number | null | undefined, tier: MistakeTier | null | undefined): boolean {
  return isUnderClockMinute(ms) && (tier === 'MISTAKE' || tier === 'BLUNDER');
}

interface ReviewedMove {
  id: string;
  side: Color;
  fen_before: string;
  uci: string;
  clock_remaining_ms: number;
  mistake_tier: MistakeTier | null;
  best_move_uci: string;
}

async function reviewedMoves(db: Db, gameId: string, moveId?: string): Promise<ReviewedMove[]> {
  const game = await db.get<{ status: string; result: string }>('SELECT status,result FROM games WHERE id=?', [gameId]);
  if (game?.status !== 'COMPLETED' || game.result === '*') throw new Error('Choose a finished game to practise its clock mistakes.');
  return db.all<ReviewedMove>(`SELECT m.id,m.side,m.fen_before,m.uci,m.clock_remaining_ms,m.mistake_tier,m.best_move_uci
    FROM game_moves m JOIN games g ON g.id=m.game_id
    WHERE g.id=? AND g.status='COMPLETED' AND g.result<>'*' AND g.analysis_status='DONE' AND m.side=g.player_color
      AND m.clock_remaining_ms>=0 AND m.clock_remaining_ms<? AND m.best_move_uci IS NOT NULL AND m.analysis_depth>0
      ${moveId === undefined ? '' : 'AND m.id=?'}
    ORDER BY m.win_prob_drop DESC,m.ply`, moveId === undefined ? [gameId, MINUTE_MS] : [gameId, MINUTE_MS, moveId]);
}

function verifiedMove(row: ReviewedMove) {
  if (!isClockMistake(row.clock_remaining_ms, row.mistake_tier)) return null;
  try {
    const position = positionFromFen(row.fen_before);
    if ((position.turn === 'white' ? 'WHITE' : 'BLACK') !== row.side || evaluateDrawState([row.fen_before]).automatic) return null;
    const played = playUci(position.clone(), row.uci);
    const reviewed = playUci(position.clone(), row.best_move_uci);
    if (!played || !reviewed || played.uci === reviewed.uci) return null;
    return { position, reviewed };
  } catch { return null; }
}

export async function listClockPressurePositions(db: Db, gameId: string): Promise<ClockPressurePosition[]> {
  const positions: ClockPressurePosition[] = [];
  const seen = new Set<string>();
  for (const row of await reviewedMoves(db, gameId)) {
    const verified = verifiedMove(row);
    if (!verified) continue;
    const key = keyOf(verified.position);
    if (seen.has(key)) continue;
    seen.add(key);
    positions.push({ id: row.id, playerColor: row.side, fen: row.fen_before, clockRemainingMs: row.clock_remaining_ms });
    if (positions.length >= POSITION_LIMIT) break;
  }
  return positions;
}

export async function checkClockPressureMove(db: Db, gameId: string, moveId: string, uci: string): Promise<{ correct: boolean; expectedSan: string }> {
  const [row] = await reviewedMoves(db, gameId, moveId);
  const verified = row && verifiedMove(row);
  if (!verified) throw new Error('Choose a verified clock position from this game.');
  const chosen = playUci(verified.position, uci);
  if (!chosen) throw new Error('That move is illegal in this position.');
  return { correct: chosen.uci === verified.reviewed.uci, expectedSan: verified.reviewed.san };
}

function verifiedPublishedPosition(exercise: Exercise) {
  if (!exercise.content_item_id || exercise.pillar !== 'ONLY_MOVE_GAUNTLET' || exercise.tree?.only_move !== true) return null;
  try {
    const position = positionFromFen(exercise.tree.solve_fen);
    if ((position.turn === 'white' ? 'WHITE' : 'BLACK') !== exercise.tree.solver_side || evaluateDrawState([exercise.tree.solve_fen]).automatic) return null;
    const best = playUci(position.clone(), exercise.tree.best_move_uci);
    return best && exercise.tree.accepted_uci.length === 1 && exercise.tree.accepted_uci[0] === best.uci ? position : null;
  } catch { return null; }
}

export async function listPublishedPressureExercises(db: Db): Promise<Exercise[]> {
  const exercises: Exercise[] = [];
  const seen = new Set<string>();
  for (const exercise of await listExercises(db, { kind: 'ONLY_MOVE', rating: await currentRating(db) })) {
    const position = verifiedPublishedPosition(exercise);
    if (!position) continue;
    const key = keyOf(position);
    if (seen.has(key)) continue;
    seen.add(key);
    exercises.push(exercise);
    if (exercises.length >= POSITION_LIMIT) break;
  }
  return exercises;
}

export async function checkPublishedPressureExercise(db: Db, exerciseId: string, uci: string) {
  const exercise = await getExercise(db, exerciseId);
  const position = exercise && verifiedPublishedPosition(exercise);
  if (!exercise || !position) throw new Error('Choose a verified published clock position.');
  const move = playUci(position, uci);
  if (!move) throw new Error('That move is illegal in this position.');
  const grade = await gradeExercise(exercise, [move.uci]);
  return { correct: grade.correct, expectedSan: grade.expectedSan, solutionSan: grade.solutionSan, explanation: exercise.strategic_explanation };
}
