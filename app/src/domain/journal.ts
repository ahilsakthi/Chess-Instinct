// TRAINING workstream — Mistake Journal → SRS (FR-COACH-04/05, FR-TAC-06, D-03, D-15).
// Every Inaccuracy, Mistake and Blunder (ΔW >= 7%, fixed — not a setting) becomes a review puzzle.
// Clean solve: consecutive_clean_solves + 1 and the interval grows; wrong: reset to 0, interval 1 day.
// Mastered (retired) at 3 consecutive clean solves; the DB CHECK forbids is_mastered with < 3 clean solves.
import type { Db, IdSource, TimeSource } from '../shared/platform';
import type { Color, MistakeTier, Phase } from '../shared/types';
import type { AnalysisProvider } from '../shared/ports';
import { addDays, ensureProfile, nextLocalDay, parseJson } from './calibration';
import { isNearEqual, lineCp } from './complexityIndex';
import { positionFromFen, uciToMove } from './featureExtractor';
import { evaluateDrawState, playUci } from './drawRules';
import { makeFen } from 'chessops/fen';
import { recordFailedExercise } from './failedReplay';

export const JOURNAL_TIERS: readonly MistakeTier[] = ['INACCURACY', 'MISTAKE', 'BLUNDER'];
/** D-15 / BRD §3.1: the single ΔW trigger used everywhere. Fixed, deliberately not configurable. */
export const JOURNAL_THRESHOLD_DW = 7;
export const GRADUATION_SOLVES = 4; // R19.4 supersedes the old three-solve rule.
/** PROPOSED growing intervals, indexed by consecutive clean solves after the update (1 -> 3 d, 2 -> 7 d). */
export const JOURNAL_INTERVALS_DAYS = [1, 3, 7, 21] as const;

export function isJournalTier(tier: MistakeTier): boolean { return JOURNAL_TIERS.includes(tier); }

/** Eligibility: tier must be Inaccuracy/Mistake/Blunder; when ΔW is known it must also be >= 7. */
export function shouldJournal(input: { tier: MistakeTier; winProbDrop?: number | null }): boolean {
  if (!isJournalTier(input.tier)) return false;
  if (input.winProbDrop != null && input.winProbDrop < JOURNAL_THRESHOLD_DW && input.tier !== 'BLUNDER') return false;
  return true;
}

export function nextIntervalDays(consecutiveAfter: number): number {
  return JOURNAL_INTERVALS_DAYS[Math.min(consecutiveAfter, JOURNAL_INTERVALS_DAYS.length - 1)]!;
}

/** A non-mating answer must contain all of the saved continuation. */
export function isCleanSolve(bestLine: readonly string[], submitted: readonly string[]): boolean {
  return bestLine.length > 0 && submitted.length === bestLine.length && bestLine.every((uci, index) => uci === submitted[index]);
}

function journalHistory(fen: string, submitted: readonly string[]): string[] | null {
  const fens = [fen];
  try {
    for (const uci of submitted) {
      if (evaluateDrawState(fens).automatic) return null;
      fens.push(playUci(fens[fens.length - 1]!, uci));
    }
  } catch {
    return null;
  }
  return fens;
}

export function journalReply(fen: string, best: readonly string[], submitted: readonly string[]): { replyUci: string | null; done: boolean } {
  const history = journalHistory(fen, submitted);
  if (!history) throw new Error('That move is illegal in this exercise.');
  const done = submitted.length >= best.length || evaluateDrawState(history).automatic !== null ||
    !submitted.every((uci, index) => uci === best[index]);
  if (done) return { replyUci: null, done: true };
  if (submitted.length % 2 === 0) return { replyUci: null, done: false };
  const replyUci = best[submitted.length]!;
  const withReply = journalHistory(fen, [...submitted, replyUci]);
  if (!withReply) return { replyUci: null, done: true };
  return { replyUci, done: submitted.length + 1 >= best.length || evaluateDrawState(withReply).automatic !== null };
}

export function isCorrectJournalAnswer(fen: string, best: readonly string[], submitted: readonly string[]): boolean {
  if (!submitted.length || submitted.length > best.length) return false;
  const exact = isCleanSolve(best, submitted);
  // A different final mating move counts only after the saved continuation, including the actual opponent replies.
  if (!exact && (submitted.length % 2 === 0 || !submitted.slice(0, -1).every((uci, index) => uci === best[index]))) return false;
  const history = journalHistory(fen, submitted);
  return !!history && (exact || evaluateDrawState(history).automatic === 'CHECKMATE');
}

export interface JournalRow {
  id: string; source_game_move_id: string | null; fen: string; player_color: Color; mistake_tier: 'INACCURACY' | 'MISTAKE' | 'BLUNDER';
  best_line_uci: string; mistake_tags: string; phase: Phase | null; autopsy_id: string | null; consecutive_clean_solves: number;
  srs_interval_days: number; srs_next_review_at: string; is_mastered: number; created_at: string;
}

export interface CreateJournalInput {
  sourceGameMoveId?: string | null; fen: string; playerColor: Color; tier: MistakeTier; winProbDrop?: number | null;
  bestLineUci: string[]; tags?: string[]; phase?: Phase | null; autopsyId?: string | null;
}

/** Creates a journal item, or returns null when the move is not journal-worthy. Idempotent per source move. */
export async function createFromMove(db: Db, ids: IdSource, time: TimeSource, input: CreateJournalInput): Promise<string | null> {
  if (!shouldJournal(input)) return null;
  if (!input.bestLineUci.length) throw new Error('Journal item needs a best line');
  if (input.sourceGameMoveId) {
    const ex = await db.get<{ id: string }>('SELECT id FROM mistake_journal WHERE source_game_move_id = ?', [input.sourceGameMoveId]);
    if (ex) {
      // A retracted explanation loses its FK. Only refresh attempted history when
      // a new explanation exists, preserving ordinary idempotent imports and SRS.
      if (input.autopsyId) await db.run(`UPDATE mistake_journal
        SET autopsy_id=?, mistake_tier=?, best_line_uci=?, mistake_tags=?, phase=?
        WHERE id=? AND autopsy_id IS NULL AND EXISTS (SELECT 1 FROM journal_attempts WHERE journal_id=?)`,
      [input.autopsyId, input.tier, JSON.stringify(input.bestLineUci), JSON.stringify(input.tags ?? []), input.phase ?? null, ex.id, ex.id]);
      return ex.id;
    }
  }
  const id = ids.newId();
  const now = time.nowIso();
  await db.run(
    `INSERT INTO mistake_journal (id, source_game_move_id, fen, player_color, mistake_tier, best_line_uci, mistake_tags, phase, autopsy_id, srs_next_review_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.sourceGameMoveId ?? null, input.fen, input.playerColor, input.tier, JSON.stringify(input.bestLineUci),
      JSON.stringify(input.tags ?? []), input.phase ?? null, input.autopsyId ?? null, nextLocalDay(now), now]);
  return id;
}

/** Journals every eligible move the player made in an analysed game (best line = best_move_uci). */
export async function createFromGame(db: Db, ids: IdSource, time: TimeSource, gameId: string): Promise<string[]> {
  const rows = await db.all<{ id: string; fen_before: string; side: Color; mistake_tier: MistakeTier; win_prob_drop: number | null; best_move_uci: string | null; phase: Phase | null; autopsy_id: string | null; motifs: string | null }>(
    `SELECT m.id, m.fen_before, m.side, m.mistake_tier, m.win_prob_drop, m.best_move_uci, m.phase, a.id AS autopsy_id, a.tactical_motifs AS motifs
     FROM game_moves m JOIN games g ON g.id = m.game_id LEFT JOIN coaching_autopsies a ON a.game_move_id = m.id
     WHERE m.game_id = ? AND m.side = g.player_color AND m.mistake_tier IN ('INACCURACY','MISTAKE','BLUNDER') AND m.best_move_uci IS NOT NULL
     ORDER BY m.ply`, [gameId]);
  const out: string[] = [];
  for (const r of rows) {
    const id = await createFromMove(db, ids, time, {
      sourceGameMoveId: r.id, fen: r.fen_before, playerColor: r.side, tier: r.mistake_tier, winProbDrop: r.win_prob_drop,
      bestLineUci: [r.best_move_uci!], tags: parseJson<string[]>(r.motifs, []), phase: r.phase, autopsyId: r.autopsy_id,
    });
    if (id) out.push(id);
  }
  return out;
}

// Keep history for superseded grades while excluding them from both practice surfaces.
export const ACTIVE_JOURNAL_GRADE = `NOT EXISTS (SELECT 1 FROM game_moves gm WHERE gm.id=j.source_game_move_id
  AND (gm.is_near_equal=1 OR gm.mistake_tier IN ('BEST','GOOD')))`;
const CURRENT_ITEM = `SELECT j.* FROM mistake_journal j WHERE j.id=? AND ${ACTIVE_JOURNAL_GRADE}`;

export async function due(db: Db, time: TimeSource, limit = 20): Promise<JournalRow[]> {
  return db.all<JournalRow>(
    `SELECT j.* FROM mistake_journal j WHERE is_mastered = 0 AND srs_next_review_at <= ? AND ${ACTIVE_JOURNAL_GRADE} ORDER BY srs_next_review_at, created_at LIMIT ?`,
    [time.nowIso(), limit]);
}

export interface JournalSubmitResult { attemptId: string; clean: boolean; consecutiveCleanSolves: number; mastered: boolean; intervalDays: number; nextReviewAt: string; bestLineUci: string[] }

export async function recordJournalMiss(db: Db, time: TimeSource, row: JournalRow, best: string[]): Promise<void> {
  const profile = await ensureProfile(db, time);
  await recordFailedExercise(db, time, { id: row.id, source: 'JOURNAL', fen: row.fen,
    rating: profile.calibrated_puzzle_rating ?? 800, themes: parseJson<string[]>(row.mistake_tags, []), solutionUci: best });
}

export async function submit(db: Db, ids: IdSource, time: TimeSource, journalId: string, moves: string[], timeSpentMs = 0, analysis?: AnalysisProvider | null, assisted = false): Promise<JournalSubmitResult> {
  const row = await db.get<JournalRow>(CURRENT_ITEM, [journalId]);
  if (!row) throw new Error(`Unknown journal item ${journalId}`);
  if (row.is_mastered) throw new Error('Journal item already mastered');
  if (time.nowMs() < Date.parse(row.srs_next_review_at)) throw new Error('This review is due later. Give your memory time before trying again.');
  const best = parseJson<string[]>(row.best_line_uci, []);
  let correct = isCorrectJournalAnswer(row.fen, best, moves);
  if (!correct && !assisted && analysis && best.length === 1 && moves.length === 1) {
    const pos = positionFromFen(row.fen), move = uciToMove(pos, moves[0]!);
    if (move) {
      pos.play(move);
      const before = (await analysis.analyse(row.fen, { depth: 16, multiPv: 3 })).lines[0];
      const after = (await analysis.analyse(makeFen(pos.toSetup()), { depth: 16, multiPv: 1 })).lines[0];
      correct = !!before && !!after && isNearEqual(lineCp(before), -lineCp(after));
    }
  }
  const clean = correct && !assisted;
  const consecutive = clean ? row.consecutive_clean_solves + 1 : 0;
  const mastered = consecutive >= GRADUATION_SOLVES;
  const interval = clean ? nextIntervalDays(consecutive) : 1;
  const now = time.nowIso();
  const next = nextLocalDay(now, interval);
  const attemptId = ids.newId();
  await db.transaction(async (tx) => {
    const current = await tx.get<JournalRow>(CURRENT_ITEM, [journalId]);
    if (!current || current.best_line_uci !== row.best_line_uci || current.is_mastered || current.srs_next_review_at !== row.srs_next_review_at || current.consecutive_clean_solves !== row.consecutive_clean_solves) throw new Error('This review has already been saved. Come back when it is due.');
    await tx.run('INSERT INTO journal_attempts (id, journal_id, submitted_moves, is_clean, time_spent_ms, attempted_at) VALUES (?, ?, ?, ?, ?, ?)',
      [attemptId, journalId, JSON.stringify(moves), clean ? 1 : 0, timeSpentMs, now]);
    await tx.run('UPDATE mistake_journal SET consecutive_clean_solves = ?, srs_interval_days = ?, srs_next_review_at = ?, is_mastered = ? WHERE id = ?',
      [consecutive, interval, next, mastered ? 1 : 0, journalId]);
    if (!correct) await recordJournalMiss(tx, time, row, best);
  });
  return { attemptId, clean, consecutiveCleanSolves: consecutive, mastered, intervalDays: interval, nextReviewAt: next, bestLineUci: best };
}
