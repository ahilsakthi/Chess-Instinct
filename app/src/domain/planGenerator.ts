// TRAINING workstream — weekly plans, daily sessions and Tournament Countdown (FR-PLAN-01..03, FR-TOUR-04).
//
// PROPOSED definitions (documented, all tunable):
// * Phase assessment is STABLE when each of the last 3 rolling 7-day windows has >= 2 completed, analysed games with
//   that phase's ACPL, and the spread of the 3 weekly mean ACPLs is <= 15% of their mean: (max - min) / mean <= 0.15.
// * Weights when both stable: OPENING .20, MIDDLEGAME .25, TACTICS .25, ENDGAME .20, STAMINA .10. Each unstable phase
//   (opening / middlegame) gets +0.15, taken proportionally from tactics/endgame/stamina — so unstable opening and
//   middlegame are always the two heaviest modules.
// * Daily session: warm-up 15 min -> focused module -> sparring -> review 10 min; remaining minutes split 60/40
//   focused/sparring. Default 75 min/day (OI-03 placeholder 60-90). One rest day per normal week (Sunday).
// * Countdown phases by days to event: >28 NONE; 15-28 BUILD (100% volume, +0.10 opening); 8-14 SHARPEN (85%, +0.15);
//   3-7 TAPER (60%, +0.20, rest at 7 and 4 days out); 2 days out LIGHT (30%, opening review only); 1 day out REST;
//   event day EVENT. BUILD rests at 21 days out, SHARPEN at 10 days out (instead of Sunday).
import type { Db, IdSource, TimeSource } from '../shared/platform';
import { DAY_MS, localDate, parseJson, readSettings, updateSettings, type TournamentSetting } from './calibration';
import { weeklyAssessment } from './middlegame';

export type PlanModule = 'OPENING' | 'MIDDLEGAME' | 'TACTICS' | 'ENDGAME' | 'STAMINA';
export const PLAN_MODULES: readonly PlanModule[] = ['OPENING', 'MIDDLEGAME', 'TACTICS', 'ENDGAME', 'STAMINA'];
export type PhaseWeights = Record<PlanModule, number>;

export const STABLE_WEIGHTS: PhaseWeights = { OPENING: 0.15, MIDDLEGAME: 0.20, TACTICS: 0.45, ENDGAME: 0.20, STAMINA: 0 };
export const UNSTABLE_BOOST = 0.05;
export const STABILITY_WINDOWS = 3;
export const STABILITY_MIN_GAMES = 2;
export const STABILITY_MAX_SPREAD = 0.15;
export const WARMUP_MINUTES = 15;
export const REVIEW_MINUTES = 10;

const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** Pure: weekly mean ACPLs (oldest -> newest, null = not enough games) -> stable? */
export function isPhaseStable(weeklyMeans: (number | null)[]): boolean {
  if (weeklyMeans.length < STABILITY_WINDOWS) return false;
  const last = weeklyMeans.slice(-STABILITY_WINDOWS);
  if (last.some((v) => v == null)) return false;
  const v = last as number[];
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  if (mean <= 0) return true;
  return (Math.max(...v) - Math.min(...v)) / mean <= STABILITY_MAX_SPREAD;
}

function normalise(w: PhaseWeights): PhaseWeights {
  const total = PLAN_MODULES.reduce((a, m) => a + w[m], 0);
  return Object.fromEntries(PLAN_MODULES.map((m) => [m, round3(w[m] / total)])) as PhaseWeights;
}

export function phaseWeights(s: { openingStable: boolean; middlegameStable: boolean }, openingBoost = 0): PhaseWeights {
  const w: PhaseWeights = { ...STABLE_WEIGHTS };
  if (!s.openingStable) w.OPENING += UNSTABLE_BOOST;
  if (!s.middlegameStable) w.MIDDLEGAME += UNSTABLE_BOOST;
  w.OPENING += openingBoost;
  const om = w.OPENING + w.MIDDLEGAME;
  const othersBase = STABLE_WEIGHTS.TACTICS + STABLE_WEIGHTS.ENDGAME + STABLE_WEIGHTS.STAMINA;
  const scale = Math.max(0, 1 - om) / othersBase;
  for (const m of ['TACTICS', 'ENDGAME', 'STAMINA'] as const) w[m] = STABLE_WEIGHTS[m] * scale;
  return normalise(w);
}

// ------------------------------------------------------------------ dates
export function dateOnly(iso: string): string { return localDate(iso); }
export function addDaysDate(date: string, n: number): string { return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10); }
export function daysBetween(from: string, to: string): number { return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS); }
/** Monday (UTC) of the week containing `date`. */
export function weekStartOf(date: string): string {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDaysDate(date, -((dow + 6) % 7));
}

// ------------------------------------------------------------------ countdown (pure)
export type CountdownPhase = 'NONE' | 'BUILD' | 'SHARPEN' | 'TAPER' | 'LIGHT' | 'REST' | 'EVENT';
export interface CountdownDay { phase: CountdownPhase; daysToEvent: number | null; volumeFactor: number; openingBoost: number; rest: boolean }

export function countdownDay(daysToEvent: number | null, isSunday: boolean): CountdownDay {
  const normal = (phase: CountdownPhase = 'NONE'): CountdownDay => ({ phase, daysToEvent, volumeFactor: 1, openingBoost: 0, rest: isSunday });
  if (daysToEvent == null || daysToEvent < 0 || daysToEvent > 28) return normal();
  if (daysToEvent === 0) return { phase: 'EVENT', daysToEvent, volumeFactor: 0, openingBoost: 0, rest: true };
  if (daysToEvent === 1) return { phase: 'REST', daysToEvent, volumeFactor: 0, openingBoost: 0, rest: true };
  if (daysToEvent === 2) return { phase: 'LIGHT', daysToEvent, volumeFactor: 0.3, openingBoost: 0.25, rest: false };
  if (daysToEvent <= 7) return { phase: 'TAPER', daysToEvent, volumeFactor: 0.6, openingBoost: 0.20, rest: daysToEvent === 7 || daysToEvent === 4 };
  if (daysToEvent <= 14) return { phase: 'SHARPEN', daysToEvent, volumeFactor: 0.85, openingBoost: 0.15, rest: daysToEvent === 10 };
  return { phase: 'BUILD', daysToEvent, volumeFactor: 1, openingBoost: 0.10, rest: daysToEvent === 21 };
}

// ------------------------------------------------------------------ plan building (pure)
export type SessionItemType = 'WARMUP' | 'FOCUSED_MODULE' | 'SPARRING' | 'REVIEW';
export interface PlanSessionItem { type: SessionItemType; module: string; minutes: number; targetCount?: number }
export interface PlanDay { date: string; rest: boolean; countdown: CountdownPhase; daysToEvent: number | null; focus: PlanModule | null; minutes: number; items: PlanSessionItem[] }
export interface WeeklyPlan { weekStart: string; weights: PhaseWeights; stability: { opening: boolean; middlegame: boolean }; tournament: TournamentSetting | null; days: PlanDay[] }

export const FOCUS_ACTIVITY: Record<PlanModule, string> = {
  OPENING: 'OPENING_SRS', MIDDLEGAME: 'MIDDLEGAME_CRUCIBLE', TACTICS: 'TACTICS_WOODPECKER_MOTIF', ENDGAME: 'ENDGAME_CURRICULUM', STAMINA: 'STAMINA_LAB',
};

/** Daily order is fixed: warm-up -> focused module -> sparring -> review (FR-PLAN-02). */
export function dailyItems(focus: PlanModule, minutes: number, light = false, openingPrep = false): PlanSessionItem[] {
  const focusModule = focus === 'OPENING' && openingPrep ? 'OPENING_PREP_KILL_DOSSIER' : FOCUS_ACTIVITY[focus];
  const budget = Math.max(0, Math.floor(minutes));
  if (!budget) return [];
  if (light) {
    const review = Math.min(5, Math.floor(budget / 3)), focused = budget - review;
    return [{ type: 'FOCUSED_MODULE', module: 'OPENING_LIGHT_REVIEW', minutes: focused, targetCount: Math.max(1, Math.floor(focused / 3)) },
      ...(review ? [{ type: 'REVIEW' as const, module: 'MISTAKE_JOURNAL', minutes: review, targetCount: 1 }] : [])];
  }
  // A 15+10 game needs about45 minutes. A short day omits the game instead of promising an unfinished one.
  const sparring = budget >= 65 ? 45 : 0, warmup = Math.min(WARMUP_MINUTES, Math.max(1, Math.floor(budget / 5)));
  const review = Math.min(REVIEW_MINUTES, Math.max(0, Math.floor((budget - sparring - warmup) / 3)));
  const focused = budget - sparring - warmup - review;
  return [
    { type: 'WARMUP', module: 'TACTICS_WARMUP', minutes: warmup, targetCount: Math.max(1, Math.floor(warmup / 3)) },
    ...(focused ? [{ type: 'FOCUSED_MODULE' as const, module: focusModule, minutes: focused, targetCount: Math.max(1, Math.floor(focused / 3)) }] : []),
    ...(sparring ? [{ type: 'SPARRING' as const, module: 'SPARRING_GAME', minutes: sparring }] : []),
    ...(review ? [{ type: 'REVIEW' as const, module: 'GAME_REVIEW_AND_JOURNAL', minutes: review, targetCount: Math.max(1, Math.floor(review / 5)) }] : []),
  ];
}

/** Smooth weighted round-robin sequence of `n` focus modules (largest weight first on ties). */
export function focusSequence(weights: PhaseWeights, n: number): PlanModule[] {
  const credit: Record<string, number> = Object.fromEntries(PLAN_MODULES.map((m) => [m, 0]));
  const out: PlanModule[] = [];
  for (let i = 0; i < n; i++) {
    let best: PlanModule = 'OPENING';
    for (const m of PLAN_MODULES) {
      credit[m]! += weights[m];
      if (credit[m]! > credit[best]! + 1e-9) best = m;
    }
    credit[best]! -= 1;
    out.push(best);
  }
  return out;
}

export function buildWeeklyPlan(input: { weekStart: string; stability: { opening: boolean; middlegame: boolean }; dailyMinutes: number; tournament: TournamentSetting | null }): WeeklyPlan {
  const base = phaseWeights({ openingStable: input.stability.opening, middlegameStable: input.stability.middlegame });
  const daysMeta = Array.from({ length: 7 }, (_, i) => {
    const date = addDaysDate(input.weekStart, i);
    const dte = input.tournament ? daysBetween(date, input.tournament.date) : null;
    return { date, cd: countdownDay(dte, i === 6) };
  });
  // Plan-level weights carry the strongest opening boost in the week (shown to the player).
  const maxBoost = Math.max(...daysMeta.map((d) => d.cd.openingBoost));
  const weekWeights = maxBoost > 0 ? phaseWeights({ openingStable: input.stability.opening, middlegameStable: input.stability.middlegame }, maxBoost) : base;
  const trainingDays = daysMeta.filter((d) => !d.cd.rest && d.cd.phase !== 'LIGHT');
  const seq = focusSequence(weekWeights, trainingDays.length);
  let k = 0;
  const days: PlanDay[] = daysMeta.map(({ date, cd }) => {
    if (cd.rest) return { date, rest: true, countdown: cd.phase, daysToEvent: cd.daysToEvent, focus: null, minutes: 0, items: [] };
    const minutes = Math.round(input.dailyMinutes * cd.volumeFactor);
    if (cd.phase === 'LIGHT') return { date, rest: false, countdown: cd.phase, daysToEvent: cd.daysToEvent, focus: 'OPENING', minutes, items: dailyItems('OPENING', minutes, true) };
    const focus = seq[k++]!;
    const prep = cd.phase !== 'NONE' && !!input.tournament;
    return { date, rest: false, countdown: cd.phase, daysToEvent: cd.daysToEvent, focus, minutes, items: dailyItems(focus, minutes, false, prep) };
  });
  return { weekStart: input.weekStart, weights: weekWeights, stability: input.stability, tournament: input.tournament, days };
}

// ------------------------------------------------------------------ DB
/** Weekly mean ACPL per phase over the last 3 rolling 7-day windows (oldest first). */
export async function weeklyPhaseAcpl(db: Db, time: TimeSource): Promise<{ opening: (number | null)[]; middlegame: (number | null)[] }> {
  const opening: (number | null)[] = [];
  const middlegame: (number | null)[] = [];
  const now = time.nowMs();
  for (let w = STABILITY_WINDOWS - 1; w >= 0; w--) {
    const to = new Date(now - w * 7 * DAY_MS).toISOString();
    const from = new Date(now - (w + 1) * 7 * DAY_MS).toISOString();
    const r = await db.get<{ no: number; o: number | null; nm: number; m: number | null }>(
      `SELECT COUNT(opening_acpl) AS no, AVG(opening_acpl) AS o, COUNT(middlegame_acpl) AS nm, AVG(middlegame_acpl) AS m FROM games
       WHERE status = 'COMPLETED' AND COALESCE(completed_at, started_at) > ? AND COALESCE(completed_at, started_at) <= ?`, [from, to]);
    opening.push(r && r.no >= STABILITY_MIN_GAMES ? r.o : null);
    middlegame.push(r && r.nm >= STABILITY_MIN_GAMES ? r.m : null);
  }
  return { opening, middlegame };
}

/**
 * FR-MID-07: the weekly middlegame assessment (trailing 7 days of middlegame exercises) feeds the plan — a week that
 * "needs work" (>= 5 attempts, pass rate < 60%, PROPOSED) keeps the middlegame boost even when its ACPL looks stable.
 */
export async function assessStability(db: Db, time: TimeSource): Promise<{ opening: boolean; middlegame: boolean }> {
  const w = await weeklyPhaseAcpl(db, time);
  const mg = await weeklyAssessment(db, time);
  return { opening: isPhaseStable(w.opening), middlegame: isPhaseStable(w.middlegame) && !mg.needsWork };
}

export interface TrainingPlanRow { id: string; week_start: string; phase_weights: string; tournament_target_date: string | null; tournament_name: string | null; plan_items: string }

// Serialize creation and regeneration on the same database. Sessions have no unique date constraint.
const planWrites = new WeakMap<Db, Promise<void>>();
function withPlanLock<T>(db: Db, work: () => Promise<T>): Promise<T> {
  const result = (planWrites.get(db) ?? Promise.resolve()).then(work);
  // The caller receives the original error. Later requests may still retry.
  planWrites.set(db, result.then(() => undefined, () => undefined));
  return result;
}

/** Generates (or regenerates in place) the plan for the week containing today / `weekStart`. */
export async function generateWeeklyPlan(db: Db, ids: IdSource, time: TimeSource, opts: { weekStart?: string; stability?: { opening: boolean; middlegame: boolean } } = {}): Promise<{ planId: string; plan: WeeklyPlan }> {
  return withPlanLock(db, () => writeWeeklyPlan(db, ids, time, opts));
}

async function writeWeeklyPlan(db: Db, ids: IdSource, time: TimeSource, opts: { weekStart?: string; stability?: WeeklyPlan['stability'] }) {
  const settings = await readSettings(db);
  const weekStart = opts.weekStart ?? weekStartOf(dateOnly(time.nowIso()));
  const stability = opts.stability ?? (await assessStability(db, time));
  const tournament = settings.tournament && settings.tournament.date >= weekStart ? settings.tournament : null;
  const plan = buildWeeklyPlan({ weekStart, stability, dailyMinutes: settings.daily_minutes, tournament });
  const weightsJson = JSON.stringify({ weights: plan.weights, stability });
  const existing = await getWeeklyPlan(db, weekStart);
  const planId = existing?.planId ?? ids.newId();
  if (existing) {
    // Results are keyed by step kind. Changing focus mid-session would credit a different exercise.
    const started = await db.all<{ session_date: string }>(
      "SELECT session_date FROM training_sessions WHERE plan_id = ? AND (completed = 1 OR json_array_length(item_results) > 0)", [planId]);
    const keep = new Set(started.map((row) => row.session_date));
    plan.days = plan.days.map((day) => keep.has(day.date)
      ? existing.days.find((old) => old.date === day.date) ?? day : day);
    await db.run('UPDATE training_plans SET phase_weights = ?, tournament_target_date = ?, tournament_name = ?, plan_items = ? WHERE id = ?',
      [weightsJson, tournament?.date ?? null, tournament?.name ?? null, JSON.stringify(plan.days), planId]);
  } else {
    await db.run('INSERT INTO training_plans (id, week_start, phase_weights, tournament_target_date, tournament_name, plan_items) VALUES (?, ?, ?, ?, ?, ?)',
      [planId, weekStart, weightsJson, tournament?.date ?? null, tournament?.name ?? null, JSON.stringify(plan.days)]);
  }
  return { planId, plan };
}

export async function getWeeklyPlan(db: Db, weekStart: string): Promise<{ planId: string; days: PlanDay[]; weights: PhaseWeights } | null> {
  const row = await db.get<TrainingPlanRow>('SELECT * FROM training_plans WHERE week_start = ?', [weekStart]);
  if (!row) return null;
  return { planId: row.id, days: parseJson<PlanDay[]>(row.plan_items, []), weights: parseJson<{ weights: PhaseWeights }>(row.phase_weights, { weights: STABLE_WEIGHTS }).weights };
}

/** Sets the target event (FR-PLAN-03): stored in settings.tournament and the current week is regenerated. */
export async function setTournament(db: Db, ids: IdSource, time: TimeSource, t: TournamentSetting | null): Promise<WeeklyPlan> {
  if(t){
    const ms=Date.parse(`${t.date}T00:00:00Z`);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(t.date)||!Number.isFinite(ms)||new Date(ms).toISOString().slice(0,10)!==t.date)throw new Error('Choose a real event date.');
    if(t.date<dateOnly(time.nowIso()))throw new Error('Choose today or a future event date, rather than a date in the past.');
    if(!t.name.trim()||t.name.trim().length>120)throw new Error('Give the event a name of 1 to120 letters.');
    t={...t,name:t.name.trim()};
  }
  await updateSettings(db, time, { tournament: t });
  return (await generateWeeklyPlan(db, ids, time)).plan;
}

export interface TrainingSessionRow { id: string; plan_id: string | null; session_date: string; items: string; item_results: string; completed: number; completed_at: string | null }

/** Today's session row (created from the week's plan on first call). Rest days return items = []. */
export async function todaySession(db: Db, ids: IdSource, time: TimeSource): Promise<{ sessionId: string; day: PlanDay }> {
  return withPlanLock(db, () => loadTodaySession(db, ids, time));
}

async function loadTodaySession(db: Db, ids: IdSource, time: TimeSource) {
  const today = dateOnly(time.nowIso());
  const weekStart = weekStartOf(today);
  let plan: { planId: string; days: PlanDay[] } | null = await getWeeklyPlan(db, weekStart);
  if (!plan) {
    const g = await writeWeeklyPlan(db, ids, time, { weekStart });
    plan = { planId: g.planId, days: g.plan.days };
  }
  const day = plan.days.find((d) => d.date === today)!;
  const existing = await db.get<{ id: string; items: string }>('SELECT id, items FROM training_sessions WHERE session_date = ?', [today]);
  if (existing) {
    const items = JSON.stringify(day.items);
    if (existing.items !== items) {
      await db.run('UPDATE training_sessions SET items = ? WHERE id = ? AND completed = 0 AND json_array_length(item_results) = 0', [items, existing.id]);
    }
    return { sessionId: existing.id, day };
  }
  const sessionId = ids.newId();
  await db.run('INSERT INTO training_sessions (id, plan_id, session_date, items) VALUES (?, ?, ?, ?)', [sessionId, plan.planId, today, JSON.stringify(day.items)]);
  return { sessionId, day };
}

export async function completeSession(db: Db, time: TimeSource, sessionId: string, itemResults: unknown[] = []): Promise<void> {
  await db.run('UPDATE training_sessions SET completed = 1, completed_at = ?, item_results = ? WHERE id = ?', [time.nowIso(), JSON.stringify(itemResults), sessionId]);
}
