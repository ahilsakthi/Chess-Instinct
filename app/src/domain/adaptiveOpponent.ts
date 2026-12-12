// Adaptive opponent ("start hard, adapt to me"): recent results -> engine ladder step. Pure and deterministic.
//
// The player never picks a difficulty. The opponent starts strong for the player's rating and moves along one number,
// the OFFSET (Elo points above the player's rating): a win raises it a lot, a draw a little, a loss lowers it only slightly.
// The offset is not stored anywhere: it is recomputed from the player's recent completed games (the games table is
// the persistence), so it survives restarts, backups and restores without a migration.
import type { Color, EngineProfile } from '../shared/types';

export type GameOutcome = 'WIN' | 'DRAW' | 'LOSS';

// Approved replacement for D-27: a learning opponent starts150 above the player and can settle at the same rating.
export const START_OFFSET = 150;
export const MIN_OFFSET = 0;
export const MAX_OFFSET = 1100;
export const OFFSET_DELTA: Record<GameOutcome, number> = { WIN: 50, DRAW: 20, LOSS: -50 };
/** Offsets above this leave the strength-limited Club+ step and play Master (full-strength engine, shorter search). */
export const MASTER_FROM_OFFSET = 700;
/** Offsets above this play Hard-Apex (full strength, longest search, draw refusal, tablebase). */
export const APEX_FROM_OFFSET = 950;
/** Stockfish's UCI_Elo ceiling (3190): a cap above ~3000 cannot be expressed, so that range is played unlimited instead. */
const CLUB_PLUS_MAX_TARGET = 3000;
const FALLBACK_RATING = 1608;
const MIN_RATING = 400;
const MAX_RATING = 3000;
/** How many of the latest completed games count. */
export const HISTORY_GAMES = 20;

export interface AdaptiveOpponent {
  profile: EngineProfile;
  /** Elo cap passed to the engine (undefined = full strength). */
  strengthCap: number | undefined;
  offset: number;
  /** Rounded, for display only. */
  approxElo: number;
}

export function nextOffset(offset: number, outcome: GameOutcome): number {
  const from = Number.isFinite(offset) ? offset : START_OFFSET;
  return Math.min(MAX_OFFSET, Math.max(MIN_OFFSET, from + (OFFSET_DELTA[outcome] ?? 0)));
}

/** Oldest -> newest. */
export function offsetFromOutcomes(outcomes: readonly GameOutcome[], start = START_OFFSET): number {
  return outcomes.slice(-HISTORY_GAMES).reduce(nextOffset, start);
}

export function outcomeOf(game: { result: string; playerColor: Color }): GameOutcome | null {
  if (game.result === '1/2-1/2') return 'DRAW';
  if (game.result !== '1-0' && game.result !== '0-1') return null;
  return (game.result === '1-0') === (game.playerColor === 'WHITE') ? 'WIN' : 'LOSS';
}

interface HistoryGame { mode: string | null; engineProfile: string; status: string; result: string; playerColor: Color; startedAt: string }

/** Games that count: finished standard games against the ladder engine (not calibration, imports or special modes). */
export function outcomesFromGames(games: readonly HistoryGame[]): GameOutcome[] {
  return [...games]
    .filter((g) => g.status === 'COMPLETED' && g.mode === 'SPARRING' && g.engineProfile.startsWith('LADDER_'))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map((g) => outcomeOf(g))
    .filter((o): o is GameOutcome => o !== null);
}

/** Rounds and clamps a rating into the range the engine can express. */
function clampRating(r: number): number {
  return Number.isFinite(r) ? Math.min(MAX_RATING, Math.max(MIN_RATING, r)) : FALLBACK_RATING;
}

/**
 * An opponent the player picked himself: the engine is capped at exactly that rating, with no automatic floor.
 * This is the "choose a rating" control on the Play screen; Auto (opponentFor below) stays the default and keeps the
 * offset floor, so the automatic opponent never drops to the player's own level.
 */
export function opponentForTarget(playerRatingIn: number, targetIn: number): AdaptiveOpponent {
  const rating = clampRating(playerRatingIn);
  const target = Math.min(MAX_RATING, Math.max(MIN_RATING, Math.round(Number.isFinite(targetIn) ? targetIn : rating)));
  // Above the Club+ cap the engine cannot be limited to an Elo, so the same rule as the ladder applies: full strength.
  if (target > CLUB_PLUS_MAX_TARGET) return { profile: 'LADDER_HARD_APEX', strengthCap: undefined, offset: target - rating, approxElo: Math.max(target, 2800) };
  return { profile: 'LADDER_CLUB_PLUS', strengthCap: target, offset: target - rating, approxElo: target };
}

/** Maps the offset onto the existing engine ladder profiles. The target Elo is always rating + offset (never below the player). */
export function opponentFor(ratingIn: number, offset: number): AdaptiveOpponent {
  // A corrupt or absurd rating must never reach the engine cap.
  const rating = Number.isFinite(ratingIn) ? Math.min(MAX_RATING, Math.max(MIN_RATING, ratingIn)) : FALLBACK_RATING;
  const o = Math.min(MAX_OFFSET, Math.max(MIN_OFFSET, Math.round(Number.isFinite(offset) ? offset : START_OFFSET)));
  const target = Math.round(rating + o);
  if (o <= 150 && target <= CLUB_PLUS_MAX_TARGET) return { profile: 'LADDER_SPARRING_HUMANLIKE', strengthCap: target, offset: o, approxElo: target };
  if (o <= MASTER_FROM_OFFSET && target <= CLUB_PLUS_MAX_TARGET) return { profile: 'LADDER_CLUB_PLUS', strengthCap: target, offset: o, approxElo: target };
  if (o <= APEX_FROM_OFFSET && target <= CLUB_PLUS_MAX_TARGET) return { profile: 'LADDER_MASTER', strengthCap: undefined, offset: o, approxElo: target };
  return { profile: 'LADDER_HARD_APEX', strengthCap: undefined, offset: o, approxElo: Math.max(target, 2800) };
}
