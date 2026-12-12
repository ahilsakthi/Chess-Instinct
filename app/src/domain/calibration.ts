// TRAINING workstream — player profile, settings, audit helpers and calibration (BRD §3.8, FR-PLAY-03,
// §5.1 calibration.*).
//
// LIGHTER START (D-29). The rating is provisional from day one and refined in three layers:
//   1. Day one: the player's self-reported Lichess Rapid rating (the seed) is the working rating, marked provisional.
//   2. Optional short Level check (speed test + about 18 adaptive puzzles, ~15 min): the puzzle staircase gives a puzzle
//      rating. It enters the estimate as ONE virtual draw against the puzzle rating, next to the PRIOR_GAMES (=2) virtual
//      draws against the seed (see provisionalRating): the same maximum-likelihood estimator as for games, so the seed
//      weighs 2:1 against the puzzle result (a puzzle rating is not a game rating, so it is deliberately not trusted more).
//   3. The first 4-6 finished standard Sparring games (derived from the games table, never stored state) are the
//      assessment games: each adds one real result against the opponent's strength to the same estimator.
//      The rating is provisional until MIN_ASSESSMENT_GAMES such games exist.
// Older PROPOSED defaults still used:
//   - game-based rating: maximum-likelihood Elo performance with a prior of PRIOR_GAMES virtual draws against
//     the seed rating (see estimateRatingFromGames).
//   - puzzle test: Elo staircase starting at the seed rating, K = max(16, 64 / 2^floor(i/10)).
import type { Db, IdSource, TimeSource } from '../shared/platform';
import { recordFailedPackPuzzle } from './failedReplay';

// ------------------------------------------------------------------ shared training helpers
export type ArsenalType = 'CLASSICAL_PRIMARY' | 'BULLETPROOF_SOLID' | 'SHARP_MUST_WIN' | 'SURPRISE_SIDELINE';
export const ARSENAL_TYPES: readonly ArsenalType[] = ['CLASSICAL_PRIMARY', 'BULLETPROOF_SOLID', 'SHARP_MUST_WIN', 'SURPRISE_SIDELINE'];

/** PROPOSED default arsenal weights (BRD §3.6). Overridden by player_profile.settings.arsenal_weights. */
export const DEFAULT_ARSENAL_WEIGHTS: Record<ArsenalType, number> = {
  CLASSICAL_PRIMARY: 0.40, BULLETPROOF_SOLID: 0.25, SHARP_MUST_WIN: 0.20, SURPRISE_SIDELINE: 0.15,
};

export interface TournamentSetting { name: string; date: string /* YYYY-MM-DD */ }

export interface TrainingSettings {
  shock_injection_rate: number;           // 0..0.5 (FR-OPEN-04)
  arsenal_weights: Record<ArsenalType, number>;
  blind_submission_threshold: number;     // FR-TAC-04
  woodpecker_cooldown_hours: number;      // 48..72 (FR-TAC-03)
  daily_minutes: number;                  // OI-03 placeholder 60-90, PROPOSED 75
  tournament: TournamentSetting | null;   // FR-TOUR-04
}

export const DEFAULT_SETTINGS: TrainingSettings = {
  shock_injection_rate: 0.28,
  arsenal_weights: { ...DEFAULT_ARSENAL_WEIGHTS },
  blind_submission_threshold: 2200,
  woodpecker_cooldown_hours: 48,
  daily_minutes: 75,
  tournament: null,
};

export type Rng = () => number;
/** Deterministic PRNG for tests and reproducible sessions. */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export function addMs(iso: string, ms: number): string { return new Date(Date.parse(iso) + ms).toISOString(); }
export function addDays(iso: string, days: number): string { return addMs(iso, days * DAY_MS); }
/** A calendar date in the phone's timezone; timestamps stay in UTC in storage. */
export function localDate(iso: string | number = Date.now()): string {
  if (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function endOfLocalDay(iso: string): string {
  const d = new Date(iso); d.setHours(23, 59, 59, 999); return d.toISOString();
}
export function nextLocalDay(iso: string, days = 1): string {
  const d = new Date(iso); d.setDate(d.getDate() + days); d.setHours(0, 0, 0, 0); return d.toISOString();
}
export function clamp(v: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, v)); }

export function isWoodpeckerCooldownHours(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 48 && value <= 72;
}

export function normalizeWoodpeckerCooldownHours(value: unknown): number {
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(number) ? clamp(number, 48, 72) : DEFAULT_SETTINGS.woodpecker_cooldown_hours;
}

export function parseJson<T>(text: unknown, fallback: T): T {
  if (typeof text !== 'string') return fallback;
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

export async function audit(db: Db, ids: IdSource, time: TimeSource, event: string, detail: Record<string, unknown>): Promise<string> {
  const id = ids.newId();
  await db.run('INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)', [id, event, JSON.stringify(detail), time.nowIso()]);
  return id;
}

// ------------------------------------------------------------------ profile & settings
export interface PlayerProfileRow {
  id: number;
  display_name: string;
  reported_lichess_rapid: number | null;
  calibrated_rating: number | null;
  calibrated_puzzle_rating: number | null;
  phase_ratings: string;
  calibration_status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETE';
  baseline_started_at: string | null;
  settings: string;
}

export const SEED_LICHESS_RAPID = 1608; // D-01

export async function ensureProfile(db: Db, time: TimeSource, opts: { displayName?: string; reportedLichessRapid?: number } = {}): Promise<PlayerProfileRow> {
  const existing = await getProfile(db);
  if (existing) return existing;
  await db.run(
    'INSERT OR IGNORE INTO player_profile (id, display_name, reported_lichess_rapid, created_at, updated_at) VALUES (1, ?, ?, ?, ?)', // OR IGNORE: two callers may race
    [opts.displayName ?? 'Player', opts.reportedLichessRapid ?? SEED_LICHESS_RAPID, time.nowIso(), time.nowIso()],
  );
  return (await getProfile(db))!;
}

export async function getProfile(db: Db): Promise<PlayerProfileRow | undefined> {
  return db.get<PlayerProfileRow>('SELECT * FROM player_profile WHERE id = 1');
}

/** Settings merged over DEFAULT_SETTINGS; works without a profile row. Values are clamped to spec ranges. */
export async function readSettings(db: Db): Promise<TrainingSettings> {
  const p = await getProfile(db);
  const raw = parseJson<Partial<TrainingSettings>>(p?.settings, {});
  const s: TrainingSettings = {
    ...DEFAULT_SETTINGS,
    ...raw,
    arsenal_weights: { ...DEFAULT_ARSENAL_WEIGHTS, ...(raw.arsenal_weights ?? {}) },
  };
  s.shock_injection_rate = clamp(Number(s.shock_injection_rate), 0, 0.5);
  s.woodpecker_cooldown_hours = normalizeWoodpeckerCooldownHours(s.woodpecker_cooldown_hours);
  return s;
}

export async function updateSettings(db: Db, time: TimeSource, patch: Partial<TrainingSettings>): Promise<TrainingSettings> {
  return db.transaction(async (tx) => {
    const profile = await ensureProfile(tx, time);
    const raw = parseJson<Record<string, unknown>>(profile.settings, {});
    const next = { ...raw, ...patch };
    await tx.run('UPDATE player_profile SET settings = ?, updated_at = ? WHERE id = 1', [JSON.stringify(next), time.nowIso()]);
    return readSettings(tx);
  });
}

/** Best current playing-strength estimate: calibrated rating, else reported seed, else 1608. */
export async function currentRating(db: Db): Promise<number> {
  const p = await getProfile(db);
  return p?.calibrated_rating ?? p?.reported_lichess_rapid ?? SEED_LICHESS_RAPID;
}
export async function currentPuzzleRating(db: Db): Promise<number> {
  const p = await getProfile(db);
  return p?.calibrated_puzzle_rating ?? p?.calibrated_rating ?? p?.reported_lichess_rapid ?? SEED_LICHESS_RAPID;
}

// ------------------------------------------------------------------ rating maths (pure)
/** Elo expected score of a player rated `r` against `opp`. */
export function eloExpected(r: number, opp: number): number { return 1 / (1 + Math.pow(10, (opp - r) / 400)); }

/** Plain Elo update. Used by the puzzle ladder (woodpecker.ts) and the calibration puzzle test. */
export function eloUpdate(rating: number, opponentRating: number, score: number, k: number): number {
  return Math.round(rating + k * (score - eloExpected(rating, opponentRating)));
}

export const PRIOR_GAMES = 2;
export interface AssessmentGameResult { opponentElo: number; score: 0 | 0.5 | 1 }

/**
 * Game-based rating estimate (documented formula, PROPOSED):
 * find R such that  sum_i E(R, opp_i) + P*E(R, seed) = sum_i s_i + P*0.5,
 * i.e. the maximum-likelihood Elo performance after adding P (=PRIOR_GAMES) virtual draws vs the seed rating.
 * The prior keeps all-win / all-loss results finite and pulls small samples toward the seed.
 * Solved by bisection on [100, 3500]; result rounded to an integer.
 */
export function estimateRatingFromGames(games: AssessmentGameResult[], seed: number, priorGames = PRIOR_GAMES): number {
  const opps = games.map((g) => g.opponentElo);
  const target = games.reduce((a, g) => a + g.score, 0) + priorGames * 0.5;
  const f = (r: number) => opps.reduce((a, o) => a + eloExpected(r, o), 0) + priorGames * eloExpected(r, seed) - target;
  if (games.length === 0 && priorGames === 0) return Math.round(seed);
  let lo = 100, hi = 3500;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > 0) hi = mid; else lo = mid;
  }
  return Math.round((lo + hi) / 2);
}

/** Next assessment-game engine cap: current estimate rounded to the nearest 50 (adaptive Sparring engine). */
export function nextAssessmentCap(games: AssessmentGameResult[], seed: number): number {
  return Math.round(estimateRatingFromGames(games, seed) / 50) * 50;
}

export interface PuzzleTestAnswer { puzzleId?: string; puzzleRating: number; correct: boolean; submittedMoves?: string[]; timeSpentMs?: number }

/** K-factor schedule for the adaptive puzzle test: 64 halving every 10 items, floor 16. */
export function puzzleTestK(index: number): number { return Math.max(16, 64 / Math.pow(2, Math.floor(index / 10))); }

/** Adaptive puzzle test (PROPOSED): Elo staircase from the seed; the next puzzle should be served at `estimate`. */
export function estimatePuzzleRating(answers: PuzzleTestAnswer[], seed: number): { rating: number; score: number; trajectory: number[] } {
  let r = seed;
  const trajectory: number[] = [];
  answers.forEach((a, i) => { r = eloUpdate(r, a.puzzleRating, a.correct ? 1 : 0, puzzleTestK(i)); trajectory.push(r); });
  const score = answers.length ? answers.filter((a) => a.correct).length / answers.length : 0;
  return { rating: r, score, trajectory };
}

// ------------------------------------------------------------------ protocol
export interface CalibrationProtocol {
  assessmentGames: number;
  timeControl: { initialSec: number; incrementSec: number };
  puzzleTestCount: number;
  openingRecallPerArsenal: number;
}
/** D-29: the Level check is the speed test + about 18 puzzles; `assessmentGames` is how many Sparring games settle the rating. */
export const DEFAULT_PROTOCOL: CalibrationProtocol = {
  assessmentGames: 4, timeControl: { initialSec: 900, incrementSec: 10 }, puzzleTestCount: 18, openingRecallPerArsenal: 20,
};

/** Sparring games needed before the rating stops being shown as provisional. */
export const MIN_ASSESSMENT_GAMES = 4;
/** Only the first this-many qualifying Sparring games refine the rating (later games move it through the monthly re-calibration). */
export const MAX_ASSESSMENT_GAMES = 6;
/** A finished game is real work only with at least this many moves by the player, unless it ended by checkmate or on the clock. */
export const MIN_PLAYER_MOVES = 10;
const QUICK_END_REASONS: readonly string[] = ['CHECKMATE', 'TIME_FORFEIT'];

/** Pure: does a finished game count (assessment games, same idea as the plan-step rule in ui/useStepCompletion.ts)? */
export function gameCountsAsReal(g: { terminationReason: string | null; playerMoves: number }): boolean {
  return (g.terminationReason != null && QUICK_END_REASONS.includes(g.terminationReason)) || g.playerMoves >= MIN_PLAYER_MOVES;
}

/**
 * Pure: provisional rating = the same estimator as for games, fed with the seed prior (PRIOR_GAMES virtual draws), the
 * optional puzzle result (one virtual draw against the puzzle rating) and the real assessment games.
 * With nothing but the seed it returns the seed.
 */
export function provisionalRating(seed: number, puzzleRating: number | null, games: AssessmentGameResult[]): number {
  const evidence: AssessmentGameResult[] = [...(puzzleRating != null ? [{ opponentElo: puzzleRating, score: 0.5 as const }] : []), ...games];
  return estimateRatingFromGames(evidence, seed);
}

export interface CalibrationRunRow {
  id: string; run_type: 'INITIAL' | 'MONTHLY'; assessment_game_ids: string; puzzle_test_score: number | null;
  opening_recall_pct: number | null; result_rating: number | null; result_puzzle_rating: number | null;
  module_levels: string; completed_at: string | null;
}

export interface ModuleLevels {
  sparringCap: number; tactics: number; middlegame: number; endgame: number;
  openingRecallPct: number | null; woodpeckerBand: [number, number];
}

/** Per-module starting difficulty (PROPOSED): engine cap = rating; Woodpecker band = puzzle rating ±150. */
export function moduleLevelsFor(rating: number, puzzleRating: number, openingRecallPct: number | null): ModuleLevels {
  return {
    sparringCap: Math.round(rating / 50) * 50,
    tactics: puzzleRating,
    middlegame: rating,
    endgame: rating,
    openingRecallPct,
    woodpeckerBand: [puzzleRating - 150, puzzleRating + 150],
  };
}

// A run that is being filled by monthlyRecalibration carries module_levels '{"inflight":true}' from its first statement, so it is never "empty".
const INFLIGHT_STALE_MS = 5 * 60_000; // a run being filled by monthlyRecalibration is filled within milliseconds; older = left by a crash
const EMPTY_RUN_SQL = "assessment_game_ids = '[]' AND puzzle_test_score IS NULL AND opening_recall_pct IS NULL AND result_puzzle_rating IS NULL AND module_levels = '{}'";

/**
 * Keeps at most ONE open (not completed) calibration run: duplicates (from older builds or two quick taps) are merged
 * into the oldest one (games and puzzle result carried over) and removed. Returns the surviving open run, if any.
 */
export async function dedupeOpenRuns(db: Db): Promise<CalibrationRunRow | undefined> {
  const open = await db.all<CalibrationRunRow>('SELECT * FROM calibration_runs WHERE completed_at IS NULL ORDER BY rowid');
  const keep = open[0];
  if (!keep || open.length === 1) return keep;
  const games = parseJson<string[]>(keep.assessment_game_ids, []);
  let { puzzle_test_score: score, result_puzzle_rating: pr, opening_recall_pct: recall } = keep;
  for (const extra of open.slice(1)) {
    for (const g of parseJson<string[]>(extra.assessment_game_ids, [])) if (!games.includes(g)) games.push(g);
    score ??= extra.puzzle_test_score; pr ??= extra.result_puzzle_rating; recall ??= extra.opening_recall_pct;
  }
  await db.transaction(async (tx) => {
    await tx.run('UPDATE calibration_runs SET assessment_game_ids = ?, puzzle_test_score = ?, result_puzzle_rating = ?, opening_recall_pct = ? WHERE id = ?',
      [JSON.stringify(games), score, pr, recall, keep.id]);
    for (const extra of open.slice(1)) await tx.run('DELETE FROM calibration_runs WHERE id = ?', [extra.id]);
  });
  return (await db.get<CalibrationRunRow>('SELECT * FROM calibration_runs WHERE id = ?', [keep.id]))!;
}

/** Removes open runs that hold no data (orphans: nothing was recorded in them), so they cannot block the monthly re-calibration. */
export async function pruneEmptyOpenRuns(db: Db, nowMs?: number): Promise<void> {
  await dedupeOpenRuns(db);
  await db.run(`DELETE FROM calibration_runs WHERE completed_at IS NULL AND ${EMPTY_RUN_SQL}`);
  // An in-flight monthly run older than a few minutes was left behind by a crash: it is prunable too.
  if (nowMs !== undefined) await db.run("DELETE FROM calibration_runs WHERE completed_at IS NULL AND json_extract(module_levels, '$.inflight') IS NOT NULL AND json_extract(module_levels, '$.inflight') < ?", [nowMs - INFLIGHT_STALE_MS]);
}

/**
 * Opens a run unless one is already open (one atomic INSERT ... WHERE NOT EXISTS, so two simultaneous callers cannot both
 * insert). Returns the id of the open run: the new one, or the one that was already open (of whichever type).
 * Stale duplicates are merged first.
 */
export async function openRunIfNone(db: Db, ids: IdSource, type: 'INITIAL' | 'MONTHLY', init?: { gameIds: string[]; puzzleRating: number | null; nowMs: number }): Promise<string> {
  await dedupeOpenRuns(db);
  // With `init` the run is born holding its data and the in-flight marker (one statement: a concurrent prune cannot see it empty).
  await db.run(
    'INSERT INTO calibration_runs (id, run_type, assessment_game_ids, result_puzzle_rating, module_levels) SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM calibration_runs WHERE completed_at IS NULL)',
    [ids.newId(), type, JSON.stringify(init?.gameIds ?? []), init?.puzzleRating ?? null, init ? JSON.stringify({ inflight: init.nowMs }) : '{}']);
  return (await dedupeOpenRuns(db))!.id;
}

export async function startCalibration(db: Db, ids: IdSource, time: TimeSource, type: 'INITIAL' | 'MONTHLY'): Promise<string> {
  await ensureProfile(db, time);
  const id = await openRunIfNone(db, ids, type);
  if (type === 'INITIAL') await db.run("UPDATE player_profile SET calibration_status = 'IN_PROGRESS', updated_at = ? WHERE id = 1 AND calibration_status = 'PENDING'", [time.nowIso()]);
  return id;
}

async function getRun(db: Db, runId: string): Promise<CalibrationRunRow> {
  const run = await db.get<CalibrationRunRow>('SELECT * FROM calibration_runs WHERE id = ?', [runId]);
  if (!run) throw new Error(`Unknown calibration run ${runId}`);
  if (run.completed_at) throw new Error('Calibration run already completed');
  return run;
}

export async function recordAssessmentGame(db: Db, runId: string, gameId: string): Promise<void> {
  const run = await getRun(db, runId);
  const list = parseJson<string[]>(run.assessment_game_ids, []);
  if (!list.includes(gameId)) list.push(gameId);
  await db.run('UPDATE calibration_runs SET assessment_game_ids = ? WHERE id = ?', [JSON.stringify(list), runId]);
}

/** Stores the adaptive puzzle-test outcome; also logs puzzle_attempts (mode CALIBRATION) for puzzles present in the DB. */
export async function submitPuzzleTest(db: Db, ids: IdSource, time: TimeSource, runId: string, answers: PuzzleTestAnswer[]): Promise<{ rating: number; score: number }> {
  return db.transaction(async (tx) => {
    const run = await getRun(tx, runId);
    if (run.puzzle_test_score !== null && run.result_puzzle_rating !== null) return { rating: run.result_puzzle_rating, score: run.puzzle_test_score };
    const seed = await currentRating(tx), est = estimatePuzzleRating(answers, seed);
    let before = seed;
    for (let i = 0; i < answers.length; i++) {
      const a = answers[i]!;
      const after = est.trajectory[i]!;
      if (a.puzzleId && (await tx.get('SELECT 1 FROM puzzles WHERE puzzle_id = ?', [a.puzzleId]))) {
        await tx.run(
          `INSERT INTO puzzle_attempts (id, puzzle_id, mode, submitted_moves, is_correct, rating_before, rating_after, time_spent_ms, attempted_at)
           VALUES (?, ?, 'CALIBRATION', ?, ?, ?, ?, ?, ?)`,
          [ids.newId(), a.puzzleId, JSON.stringify(a.submittedMoves ?? []), a.correct ? 1 : 0, before, after, a.timeSpentMs ?? 0, time.nowIso()],
        );
        if (!a.correct) await recordFailedPackPuzzle(tx, time, a.puzzleId);
      }
      before = after;
    }
    await tx.run('UPDATE calibration_runs SET puzzle_test_score = ?, result_puzzle_rating = ? WHERE id = ?', [est.score, est.rating, runId]);
    return { rating: est.rating, score: est.score };
  });
}

export async function submitOpeningRecall(db: Db, runId: string, result: { correct: number; total: number }): Promise<number | null> {
  await getRun(db, runId);
  const pct = result.total > 0 ? (100 * result.correct) / result.total : null;
  await db.run('UPDATE calibration_runs SET opening_recall_pct = ? WHERE id = ?', [pct, runId]);
  return pct;
}

interface GameResultRow { player_color: 'WHITE' | 'BLACK'; result: string; engine_strength_cap: number | null; opponent_rating: number | null }
function scoreFor(row: GameResultRow): 0 | 0.5 | 1 | null {
  if (row.result === '1/2-1/2') return 0.5;
  if (row.result === '1-0') return row.player_color === 'WHITE' ? 1 : 0;
  if (row.result === '0-1') return row.player_color === 'BLACK' ? 1 : 0;
  return null;
}
function toAssessment(rows: GameResultRow[]): AssessmentGameResult[] {
  const out: AssessmentGameResult[] = [];
  for (const r of rows) {
    const s = scoreFor(r);
    const opp = r.engine_strength_cap ?? r.opponent_rating;
    if (s !== null && opp != null) out.push({ opponentElo: opp, score: s });
  }
  return out;
}

// ------------------------------------------------------------------ assessment games from normal Sparring (D-29)
export interface SparringAssessment {
  /** Qualifying finished standard Sparring games, oldest first, capped at MAX_ASSESSMENT_GAMES. */
  counted: number;
  /** More qualifying games exist than MAX_ASSESSMENT_GAMES (the rating is then moved by the monthly re-calibration only). */
  beyondWindow: boolean;
  /** The counted games that have a known opponent strength (games against the uncapped Master / Apex steps have none). */
  results: AssessmentGameResult[];
}

/**
 * Reads the assessment games from the games table: finished standard-start Sparring games against the ladder engine,
 * long enough to be real (gameCountsAsReal). Derived on every call, so it survives restarts, backups and restores.
 */
export async function sparringAssessment(db: Db): Promise<SparringAssessment> {
  const rows = await db.all<GameResultRow & { termination_reason: string | null; player_moves: number }>(
    `SELECT g.player_color, g.result, g.engine_strength_cap, g.opponent_rating, g.termination_reason,
            (SELECT COUNT(*) FROM game_moves m WHERE m.game_id = g.id AND m.side = g.player_color) AS player_moves
       FROM games g
      WHERE g.status = 'COMPLETED' AND g.source = 'IN_APP_SPARRING' AND g.engine_profile LIKE 'LADDER!_%' ESCAPE '!'
        AND g.starting_fen LIKE 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w %'
      ORDER BY g.started_at, g.rowid`);
  const real = rows.filter((r) => scoreFor(r) !== null && gameCountsAsReal({ terminationReason: r.termination_reason, playerMoves: Number(r.player_moves) }));
  const used = real.slice(0, MAX_ASSESSMENT_GAMES);
  return { counted: used.length, beyondWindow: real.length > MAX_ASSESSMENT_GAMES, results: toAssessment(used) };
}

/** Puzzle rating of the latest Level check (a completed INITIAL run), or null when it was not done. */
export async function levelCheckPuzzleRating(db: Db): Promise<number | null> {
  const r = await db.get<{ result_puzzle_rating: number | null }>(
    "SELECT result_puzzle_rating FROM calibration_runs WHERE run_type = 'INITIAL' AND completed_at IS NOT NULL AND result_puzzle_rating IS NOT NULL ORDER BY rowid DESC LIMIT 1");
  return r?.result_puzzle_rating ?? null;
}

/**
 * Called after a finished Sparring game: while the player is inside the first MAX_ASSESSMENT_GAMES qualifying games the
 * working rating is recomputed from seed + Level check puzzle result + those games (provisionalRating). Idempotent.
 * Returns the new rating, or null when nothing changed. Later games never overwrite a monthly re-calibration.
 */
export async function refineRatingFromSparring(db: Db, ids: IdSource, time: TimeSource): Promise<number | null> {
  const profile = await ensureProfile(db, time);
  const a = await sparringAssessment(db);
  if (a.counted === 0 || a.beyondWindow) return null;
  // Once a monthly re-calibration exists (or the first 30 days are over) the rating belongs to it: the first-games
  // estimate is recomputed from the seed and would silently discard it.
  if (await db.get("SELECT 1 FROM calibration_runs WHERE run_type = 'MONTHLY' AND completed_at IS NOT NULL LIMIT 1")) return null;
  if (profile.baseline_started_at && time.nowMs() - Date.parse(profile.baseline_started_at) >= 30 * DAY_MS) return null;
  const seed = profile.reported_lichess_rapid ?? SEED_LICHESS_RAPID;
  const rating = provisionalRating(seed, await levelCheckPuzzleRating(db), a.results);
  if (rating === profile.calibrated_rating) return null;
  const now = time.nowIso();
  await db.transaction(async (tx) => {
    await tx.run('UPDATE player_profile SET calibrated_rating = ?, updated_at = ? WHERE id = 1', [rating, now]);
    await tx.run("INSERT INTO rating_history (id, source, rating, recorded_at) VALUES (?, 'APP_CALIBRATED', ?, ?)", [ids.newId(), rating, now]);
    await audit(tx, ids, time, 'RATING_REFINED', { rating, games: a.counted });
  });
  return rating;
}

/** The 30-day baseline starts on the first plan day (D-29), not after a Level check. Idempotent. */
export async function startBaselineIfNeeded(db: Db, time: TimeSource): Promise<void> {
  await ensureProfile(db, time);
  await db.run('UPDATE player_profile SET baseline_started_at = ?, updated_at = ? WHERE id = 1 AND baseline_started_at IS NULL', [time.nowIso(), time.nowIso()]);
}

export interface CalibrationResult { runId: string; rating: number; puzzleRating: number; moduleLevels: ModuleLevels; baselineStarted: boolean }

/**
 * Completes a run.
 *  - INITIAL (the Level check, D-29): rating = provisionalRating(reported seed, this run's puzzle rating, the player's
 *    Sparring assessment games and any games recorded in the run). Baseline: started here only if no plan day started it yet.
 *  - MONTHLY: game results default to the run's games read from `games` (opponent strength = engine_strength_cap, else
 *    opponent_rating), prior = MONTHLY_PRIOR_GAMES virtual draws against the current rating.
 * `opts.games` / `opts.priorGames` override the evidence (tests, monthlyRecalibration): then the plain game estimator is used.
 */
export async function completeCalibration(db: Db, ids: IdSource, time: TimeSource, runId: string, opts: { games?: AssessmentGameResult[]; priorGames?: number } = {}): Promise<CalibrationResult> {
  const run = await getRun(db, runId);
  const profile = await ensureProfile(db, time);
  const reported = profile.reported_lichess_rapid ?? SEED_LICHESS_RAPID;
  const seed = profile.calibrated_rating ?? reported;
  let games = opts.games;
  if (!games) {
    const gameIds = parseJson<string[]>(run.assessment_game_ids, []);
    const rows: GameResultRow[] = [];
    for (const gid of gameIds) {
      const r = await db.get<GameResultRow>("SELECT player_color, result, engine_strength_cap, opponent_rating FROM games WHERE id = ? AND status = 'COMPLETED'", [gid]);
      if (r) rows.push(r);
    }
    games = toAssessment(rows);
  }
  // A Level check after ANY completed run (an earlier Level check or a monthly re-calibration) is blended into the current rating.
  const redo = run.run_type === 'INITIAL' && !!(await db.get('SELECT 1 FROM calibration_runs WHERE completed_at IS NOT NULL AND id <> ? LIMIT 1', [runId]));
  let rating: number;
  if (!opts.games && redo) {
    // A repeated Level check never resets the rating to the self-reported seed: the new puzzle result is blended into the
    // CURRENT rating (one virtual draw against the prior's two), and the games are not counted a second time.
    rating = run.result_puzzle_rating != null ? estimateRatingFromGames([{ opponentElo: run.result_puzzle_rating, score: 0.5 }], seed) : seed;
  } else if (!opts.games && run.run_type === 'INITIAL') {
    rating = provisionalRating(reported, run.result_puzzle_rating, [...games, ...(await sparringAssessment(db)).results]);
  } else {
    rating = estimateRatingFromGames(games, seed, opts.priorGames ?? (run.run_type === 'MONTHLY' ? MONTHLY_PRIOR_GAMES : PRIOR_GAMES));
  }
  const puzzleRating = run.result_puzzle_rating ?? profile.calibrated_puzzle_rating ?? rating;
  const levels = moduleLevelsFor(rating, puzzleRating, run.opening_recall_pct);
  const now = time.nowIso();
  let baselineStarted = false;
  await db.transaction(async (tx) => {
    await tx.run('UPDATE calibration_runs SET result_rating = ?, result_puzzle_rating = ?, module_levels = ?, completed_at = ? WHERE id = ?',
      [rating, puzzleRating, JSON.stringify(levels), now, runId]);
    baselineStarted = run.run_type === 'INITIAL' && profile.baseline_started_at == null;
    await tx.run(
      `UPDATE player_profile SET calibrated_rating = ?, calibrated_puzzle_rating = ?, calibration_status = 'COMPLETE',
         baseline_started_at = COALESCE(baseline_started_at, ?), updated_at = ? WHERE id = 1`,
      [rating, puzzleRating, baselineStarted ? now : null, now],
    );
    if (!redo || rating !== profile.calibrated_rating) await tx.run("INSERT INTO rating_history (id, source, rating, recorded_at) VALUES (?, 'APP_CALIBRATED', ?, ?)", [ids.newId(), rating, now]);
    await tx.run("INSERT INTO rating_history (id, source, rating, recorded_at) VALUES (?, 'APP_PUZZLE', ?, ?)", [ids.newId(), puzzleRating, now]);
    await audit(tx, ids, time, 'CALIBRATION_COMPLETED', { runId, runType: run.run_type, rating, puzzleRating, games: games!.length, baselineStarted });
  });
  return { runId, rating, puzzleRating, moduleLevels: levels, baselineStarted };
}

export const MONTHLY_PRIOR_GAMES = 4;
export const MIN_MONTHLY_GAMES = 4;

/**
 * True when no calibration completed in the last 30 days. A player who never did the Level check has no completed run:
 * the first plan day (baseline start) is then the reference, so the first monthly run comes 30 days after it.
 */
export async function isMonthlyRecalibrationDue(db: Db, time: TimeSource): Promise<boolean> {
  const last = await db.get<{ c: string | null }>('SELECT MAX(completed_at) AS c FROM calibration_runs WHERE completed_at IS NOT NULL');
  const ref = last?.c ?? (await getProfile(db))?.baseline_started_at ?? null;
  if (!ref) return false; // nothing to count 30 days from (no completed run and no plan day yet): not due
  return time.nowMs() - Date.parse(ref) >= 30 * DAY_MS;
}

/**
 * Monthly re-calibration (FR-PLAY-01): trailing-30-day completed in-app games with an engine cap plus imported
 * Lichess/OTB games with an opponent rating, prior = MONTHLY_PRIOR_GAMES virtual draws vs the current rating.
 * With fewer than MIN_MONTHLY_GAMES results the rating is carried forward unchanged (still recorded as a run).
 * Puzzle rating = current ladder rating.
 */
export async function monthlyRecalibration(db: Db, ids: IdSource, time: TimeSource): Promise<CalibrationResult & { gamesUsed: number }> {
  const profile = await ensureProfile(db, time);
  const current = profile.calibrated_rating ?? profile.reported_lichess_rapid ?? SEED_LICHESS_RAPID;
  const since = addDays(time.nowIso(), -30);
  const candidates = await db.all<GameResultRow & { id: string; termination_reason: string | null; player_moves: number }>(
    `SELECT g.id, g.player_color, g.result, g.engine_strength_cap, g.opponent_rating, g.termination_reason,
       (SELECT COUNT(*) FROM game_moves m WHERE m.game_id = g.id AND m.side = g.player_color) AS player_moves FROM games g
     WHERE g.status = 'COMPLETED' AND COALESCE(g.completed_at, g.started_at) >= ?
       AND g.source = 'IN_APP_SPARRING' AND g.engine_profile LIKE 'LADDER!_%' ESCAPE '!'
       AND g.starting_fen LIKE 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w %'
       AND g.time_control_initial_sec >= 600`, [since]);
  const rows = candidates.filter((g) => gameCountsAsReal({ terminationReason: g.termination_reason, playerMoves: g.player_moves }));
  const games = toAssessment(rows);
  const used = games.length >= MIN_MONTHLY_GAMES ? games : [];
  const runId = await openRunIfNone(db, ids, 'MONTHLY', { gameIds: rows.map((r) => r.id), puzzleRating: profile.calibrated_puzzle_rating, nowMs: time.nowMs() });
  if ((await db.get<{ run_type: string }>('SELECT run_type FROM calibration_runs WHERE id = ?', [runId]))?.run_type !== 'MONTHLY') {
    throw new Error('A calibration run is already open: finish it before the monthly re-calibration.'); // never complete another run as a MONTHLY one
  }
  await db.run('UPDATE calibration_runs SET assessment_game_ids = ?, result_puzzle_rating = ? WHERE id = ?',
    [JSON.stringify(rows.map((r) => r.id)), profile.calibrated_puzzle_rating, runId]);
  // With no games the prior alone solves to exactly the current rating (carry-forward).
  let res: CalibrationResult;
  try {
    res = await completeCalibration(db, ids, time, runId, { games: used, priorGames: MONTHLY_PRIOR_GAMES });
  } catch (e) {
    await db.run('DELETE FROM calibration_runs WHERE id = ? AND completed_at IS NULL', [runId]); // never leave an immortal open run behind
    throw e;
  }
  return { ...res, gamesUsed: used.length };
}
