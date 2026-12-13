// TRAINING workstream — KPIs BO-01..BO-10, baseline period, Day-30 recalibration and Readiness Index
// (BRD §1.3, §3.8, §6.3, D-06, FR-STAT-*).
//
// Units (binding convention, shared/types.ts EVAL_CONVENTION): games.eval_at_move_15 is in PAWNS from the player's
// side; clock_reserve_pct_move_15 is 0..100 (both written by services/analysisPipeline.ts). "Rapid/Classical" = time_control_initial_sec >= 600.
//
// Day-30 rule (BRD §3.8, PROPOSED): target = baseline improved by the KPI's proposed relative % and bounded by its
// proposed absolute value. Higher-is-better: baseline >= bound ? baseline (hold) : min(bound, baseline * (1 + r)).
// Lower-is-better: baseline <= bound ? baseline : max(bound, baseline * (1 - r)). No baseline -> spec default.
// BO-08 (hard lock) and BO-10 (positive trend) are not recalibrated.
//
// Readiness Index (PROPOSED): 100 * Σ w_k s_k / Σ w_k over KPIs with data, s_k ∈ [0,1]:
//   higher-better s = min(1, value / target) (target <= 0: value >= target ? 1 : 0);
//   lower-better  s = value <= target ? 1 : (target > 0 ? target / value : 1 / (1 + value));
//   BO-10 (slope, pts per 30 d) s = value >= 0 ? 1 : max(0, 1 + value / 50).
//   Weights: BO-01 .15, BO-02 .15, BO-03 .15, BO-04 .10, BO-05 .10, BO-06 .10, BO-07 .05, BO-08 .05, BO-09 .10, BO-10 .05.
import { STANDARD_START_SQL } from './startPosition';
import type { Db, IdSource, TimeSource } from '../shared/platform';
import { DAY_MS, addDays, audit, getProfile, localDate } from './calibration';

export type KpiId = 'BO-01' | 'BO-02' | 'BO-03' | 'BO-04' | 'BO-05' | 'BO-06' | 'BO-07' | 'BO-08' | 'BO-09' | 'BO-10';
export const KPI_IDS: readonly KpiId[] = ['BO-01', 'BO-02', 'BO-03', 'BO-04', 'BO-05', 'BO-06', 'BO-07', 'BO-08', 'BO-09', 'BO-10'];
export type Direction = 'HIGHER' | 'LOWER';

export interface KpiSpec { id: KpiId; label: string; unit: string; direction: Direction; specTarget: number; relImprovement: number | null; bound: number; weight: number }

export const KPI_SPECS: Record<KpiId, KpiSpec> = {
  'BO-01': { id: 'BO-01', label: 'First-try repertoire recall', unit: '%', direction: 'HIGHER', specTarget: 90, relImprovement: 0.15, bound: 90, weight: 0.15 },
  'BO-02': { id: 'BO-02', label: 'Games with move-15 eval >= -0.50 and >= 60% clock', unit: '%', direction: 'HIGHER', specTarget: 70, relImprovement: 0.15, bound: 70, weight: 0.15 },
  'BO-03': { id: 'BO-03', label: 'Middlegame blunders per game', unit: 'per game', direction: 'LOWER', specTarget: 0, relImprovement: 0.40, bound: 0, weight: 0.15 },
  'BO-04': { id: 'BO-04', label: 'Top-3 recurring themes per game', unit: 'per game', direction: 'LOWER', specTarget: 0, relImprovement: 0.50, bound: 0, weight: 0.10 },
  'BO-05': { id: 'BO-05', label: 'First-attempt blind calculation (3-5 ply)', unit: '%', direction: 'HIGHER', specTarget: 70, relImprovement: 0.15, bound: 70, weight: 0.10 },
  'BO-06': { id: 'BO-06', label: 'Impulsive-blitz flags per rapid/classical game', unit: 'per game', direction: 'LOWER', specTarget: 0, relImprovement: 0.50, bound: 0, weight: 0.10 },
  'BO-07': { id: 'BO-07', label: 'Conversion of +2.0 starts', unit: '%', direction: 'HIGHER', specTarget: 80, relImprovement: 0.15, bound: 80, weight: 0.05 },
  'BO-08': { id: 'BO-08', label: 'Takeback rate', unit: '%', direction: 'LOWER', specTarget: 0, relImprovement: null, bound: 0, weight: 0.05 },
  'BO-09': { id: 'BO-09', label: 'Plan completion days per week', unit: 'days/week', direction: 'HIGHER', specTarget: 5, relImprovement: 0.25, bound: 5, weight: 0.10 },
  'BO-10': { id: 'BO-10', label: 'Lichess rapid/classical rating slope (90 d)', unit: 'pts / 30 d', direction: 'HIGHER', specTarget: 0, relImprovement: null, bound: 0, weight: 0.05 },
};

export const BASELINE_DAYS = 30;

export interface KpiValue { kpiId: KpiId; value: number | null; sampleSize: number; detail?: Record<string, number | null> }
export interface Window { fromIso: string; toIso: string }

const pct = (num: number, den: number) => (den > 0 ? (100 * num) / den : null);
const RAPID = 'time_control_initial_sec >= 600';
/** BO-02 / BO-03 / BO-06 describe games from the standard start only (audit M1): set-up positions put "move 15" anywhere. */
const STD = STANDARD_START_SQL();
const done = "status = 'COMPLETED' AND COALESCE(completed_at, started_at) >= ? AND COALESCE(completed_at, started_at) <= ?";

/** Least-squares slope of (t, y) with t in days; returns points per 30 days. */
export function slopePer30Days(points: { tMs: number; y: number }[]): number | null {
  if (points.length < 2 || Math.max(...points.map((p) => p.tMs)) - Math.min(...points.map((p) => p.tMs)) < 14 * DAY_MS) return null;
  const xs = points.map((p) => p.tMs / DAY_MS), ys = points.map((p) => p.y);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0, den = 0;
  for (let i = 0; i < xs.length; i++) { num += (xs[i]! - mx) * (ys[i]! - my); den += (xs[i]! - mx) ** 2; }
  return den === 0 ? null : (num / den) * 30;
}

export async function computeKpis(db: Db, w: Window): Promise<KpiValue[]> {
  const P = [w.fromIso, w.toIso];
  const out: KpiValue[] = [];

  const b1 = (await db.get<{ t: number; c: number | null }>('SELECT COUNT(*) AS t, SUM(is_correct) AS c FROM srs_review_log WHERE was_first_try = 1 AND reviewed_at >= ? AND reviewed_at <= ?', P))!;
  out.push({ kpiId: 'BO-01', value: pct(b1.c ?? 0, b1.t), sampleSize: b1.t });

  const b2 = (await db.get<{ t: number; ok: number | null }>(
    `SELECT COUNT(*) AS t, SUM(CASE WHEN eval_at_move_15 >= -0.5 AND clock_reserve_pct_move_15 >= 60 THEN 1 ELSE 0 END) AS ok
     FROM games WHERE ${done} AND ${STD} AND ${RAPID} AND eval_at_move_15 IS NOT NULL AND clock_reserve_pct_move_15 IS NOT NULL`, P))!;
  out.push({ kpiId: 'BO-02', value: pct(b2.ok ?? 0, b2.t), sampleSize: b2.t });

  const b3 = (await db.get<{ t: number; b: number | null; acpl: number | null }>(
    `SELECT COUNT(middlegame_blunders) AS t, AVG(middlegame_blunders) AS b, AVG(middlegame_acpl) AS acpl FROM games WHERE ${done} AND ${STD}`, P))!;
  out.push({ kpiId: 'BO-03', value: b3.t ? b3.b : null, sampleSize: b3.t, detail: { middlegameAcpl: b3.acpl } });

  const themes = await db.all<{ theme: string; n: number }>(
    `SELECT j.value AS theme, COUNT(*) AS n FROM coaching_autopsies a JOIN game_moves m ON m.id = a.game_move_id JOIN games g ON g.id = m.game_id,
       json_each(json_array(json(a.tactical_motifs), json(a.positional_laws_broken))) arr, json_each(arr.value) j
     WHERE m.side = g.player_color AND g.status = 'COMPLETED' AND g.analysis_status = 'DONE'
       AND COALESCE(g.completed_at, g.started_at) >= ? AND COALESCE(g.completed_at, g.started_at) <= ? GROUP BY j.value ORDER BY n DESC LIMIT 3`, P);
  const g4 = (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM games WHERE ${done} AND analysis_status = 'DONE'`, P))!.n;
  const top3 = themes.reduce((a, t) => a + t.n, 0);
  out.push({ kpiId: 'BO-04', value: g4 ? top3 / g4 : null, sampleSize: g4 });

  const b5 = (await db.get<{ t: number; ok: number | null }>(
    `SELECT COUNT(*) AS t, SUM(is_passed) AS ok FROM middlegame_attempts a JOIN middlegame_exercises e ON e.id = a.exercise_id
     WHERE e.pillar = 'BLIND_VISUALISATION' AND e.calc_depth_plies BETWEEN 3 AND 5 AND a.created_at >= ? AND a.created_at <= ?
       AND a.created_at = (SELECT MIN(a2.created_at) FROM middlegame_attempts a2 WHERE a2.exercise_id = a.exercise_id)`, P))!;
  out.push({ kpiId: 'BO-05', value: pct(b5.ok ?? 0, b5.t), sampleSize: b5.t });

  const b6 = (await db.get<{ t: number; f: number | null }>(
    `SELECT COUNT(*) AS t, SUM((SELECT COUNT(*) FROM game_moves m WHERE m.game_id = g.id AND m.side = g.player_color AND m.time_flag = 'IMPULSIVE_BLITZ')) AS f
     FROM games g WHERE ${done} AND ${STD} AND ${RAPID}`, P))!;
  out.push({ kpiId: 'BO-06', value: b6.t ? (b6.f ?? 0) / b6.t : null, sampleSize: b6.t });

  const conv = (await db.get<{ t: number; won: number | null }>(
    `SELECT COUNT(*) AS t, SUM(CASE WHEN (result = '1-0' AND player_color = 'WHITE') OR (result = '0-1' AND player_color = 'BLACK') THEN 1 ELSE 0 END) AS won
     FROM games WHERE ${done} AND source = 'IN_APP_CONVERSION'`, P))!;
  const tort = (await db.get<{ t: number; held: number | null }>(
    `SELECT COUNT(*) AS t, SUM(CASE WHEN (SELECT MAX(ply) FROM game_moves m WHERE m.game_id = g.id) > 80 THEN 1 ELSE 0 END) AS held
     FROM games g WHERE ${done} AND source = 'IN_APP_TORTURE'`, P))!;
  out.push({ kpiId: 'BO-07', value: pct(conv.won ?? 0, conv.t), sampleSize: conv.t, detail: { tortureHoldPct: pct(tort.held ?? 0, tort.t), tortureGames: tort.t } });

  // BO-08 is a hard lock: no takeback path exists, so the rate is 0 by construction (BRD §1.3 "Hardcoded lock").
  out.push({ kpiId: 'BO-08', value: 0, sampleSize: 0, detail: { hiddenEvalCompliancePct: 100 } });

  const days = (await db.get<{ n: number }>('SELECT COUNT(DISTINCT session_date) AS n FROM training_sessions WHERE completed = 1 AND session_date >= ? AND session_date <= ?',
    [localDate(w.fromIso), localDate(w.toIso)]))!.n;
  const firstPlan = await db.get<{ first: string | null }>('SELECT MIN(session_date) AS first FROM training_sessions WHERE session_date >= ? AND session_date <= ?', [localDate(w.fromIso), localDate(w.toIso)]);
  const observedFrom = firstPlan?.first ?? localDate(w.toIso);
  const weeks = Math.max(1, (Date.parse(`${localDate(w.toIso)}T00:00:00Z`) - Date.parse(`${observedFrom}T00:00:00Z`) + DAY_MS) / (7 * DAY_MS));
  const anyPlan = (await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM training_sessions WHERE session_date >= ? AND session_date <= ?', [localDate(w.fromIso), localDate(w.toIso)]))!.n;
  out.push({ kpiId: 'BO-09', value: anyPlan ? days / weeks : null, sampleSize: anyPlan });

  const from90 = addDays(w.toIso, -90);
  const rh = await db.all<{ rating: number; recorded_at: string }>(
    "SELECT rating, recorded_at FROM rating_history WHERE source IN ('LICHESS_RAPID','LICHESS_CLASSICAL') AND recorded_at >= ? AND recorded_at <= ? ORDER BY recorded_at", [from90, w.toIso]);
  out.push({ kpiId: 'BO-10', value: slopePer30Days(rh.map((r) => ({ tMs: Date.parse(r.recorded_at), y: r.rating }))), sampleSize: rh.length });
  return out;
}

// ------------------------------------------------------------------ baseline & targets
export interface KpiTargetRow { id: string; kpi_id: KpiId; baseline_value: number | null; target_value: number; status: string; set_by: string; effective_from: string }

/** Writes the spec-default targets once (status BASELINING during days 1-30). */
export async function seedSpecDefaults(db: Db, ids: IdSource, time: TimeSource): Promise<number> {
  const existing = new Set((await db.all<{ kpi_id: string }>('SELECT DISTINCT kpi_id FROM kpi_targets')).map((row) => row.kpi_id));
  const missing = KPI_IDS.filter((id) => !existing.has(id));
  if (!missing.length) return 0;
  await db.run(`INSERT INTO kpi_targets (id, kpi_id, target_value, status, set_by, effective_from) VALUES
    ${missing.map(() => "(?, ?, ?, 'BASELINING', 'SPEC_DEFAULT', ?)").join(',')}`,
    missing.flatMap((id) => [ids.newId(), id, KPI_SPECS[id].specTarget, time.nowIso()]));
  return missing.length;
}

export async function currentTargets(db: Db): Promise<Partial<Record<KpiId, KpiTargetRow>>> {
  const rows = await db.all<KpiTargetRow>("SELECT * FROM kpi_targets WHERE status <> 'SUPERSEDED' ORDER BY effective_from");
  const out: Partial<Record<KpiId, KpiTargetRow>> = {};
  for (const r of rows) out[r.kpi_id] = r; // latest wins
  return out;
}

export interface BaselineStatus { started: boolean; startedAt: string | null; day: number | null; inBaseline: boolean; day30Reached: boolean }

export async function baselineStatus(db: Db, time: TimeSource): Promise<BaselineStatus> {
  const p = await getProfile(db);
  const start = p?.baseline_started_at ?? null;
  if (!start) return { started: false, startedAt: null, day: null, inBaseline: false, day30Reached: false };
  const day = Math.floor((Date.parse(`${localDate(time.nowIso())}T00:00:00Z`) - Date.parse(`${localDate(start)}T00:00:00Z`)) / DAY_MS) + 1;
  return { started: true, startedAt: start, day, inBaseline: day <= BASELINE_DAYS, day30Reached: day > BASELINE_DAYS };
}

/** Pure Day-30 rule (see header). */
export function proposeTarget(spec: KpiSpec, baseline: number | null): number {
  if (baseline == null || spec.relImprovement == null) return spec.specTarget;
  if (spec.direction === 'HIGHER' && baseline <= 0) return spec.specTarget;
  const r = spec.relImprovement;
  if (spec.direction === 'HIGHER') return baseline >= spec.bound ? baseline : Math.min(spec.bound, baseline * (1 + r));
  return baseline <= spec.bound ? baseline : Math.max(spec.bound, baseline * (1 - r));
}

export interface TargetProposal { kpiId: KpiId; baseline: number | null; proposedTarget: number; rule: string }

/** Proposals from the baseline window (days 1-30). Throws before Day 30 unless `force`. */
export async function proposeDay30Targets(db: Db, time: TimeSource, opts: { force?: boolean } = {}): Promise<TargetProposal[]> {
  const st = await baselineStatus(db, time);
  if (!st.started) throw new Error('Baseline has not started (open the plan for today first)');
  if (!st.day30Reached && !opts.force) throw new Error(`Baseline still running (day ${st.day} of ${BASELINE_DAYS})`);
  const fromIso = st.startedAt!;
  const toIso = addDays(fromIso, BASELINE_DAYS);
  const kpis = await computeKpis(db, { fromIso, toIso });
  return kpis.map((k) => {
    const spec = KPI_SPECS[k.kpiId];
    const t = Math.round(proposeTarget(spec, k.value) * 100) / 100;
    const rule = spec.relImprovement == null ? 'FIXED_SPEC_TARGET' : k.value == null ? 'NO_BASELINE_SPEC_DEFAULT'
      : `${spec.direction === 'HIGHER' ? '+' : '-'}${Math.round(spec.relImprovement * 100)}% bounded by ${spec.bound}`;
    return { kpiId: k.kpiId, baseline: k.value == null ? null : Math.round(k.value * 100) / 100, proposedTarget: t, rule };
  });
}

/**
 * Writes accepted proposals (all, or those whose kpiId is in `acceptedIds`; a `targetOverrides` value replaces the
 * proposal) as ACTIVE rows with set_by DAY30_RECALIBRATION, supersedes older rows, and writes an audit_log entry.
 */
export async function acceptDay30Targets(db: Db, ids: IdSource, time: TimeSource, proposals: TargetProposal[], opts: { acceptedIds?: KpiId[]; targetOverrides?: Partial<Record<KpiId, number>> } = {}): Promise<string[]> {
  const chosen = proposals.filter((p) => !opts.acceptedIds || opts.acceptedIds.includes(p.kpiId));
  const written: string[] = [];
  await db.transaction(async (tx) => {
    const now = time.nowIso();
    for (const p of proposals.filter((p) => !chosen.includes(p))) {
      await tx.run("UPDATE kpi_targets SET status = 'ACTIVE' WHERE kpi_id = ? AND status = 'BASELINING'", [p.kpiId]);
    }
    for (const p of chosen) {
      await tx.run("UPDATE kpi_targets SET status = 'SUPERSEDED' WHERE kpi_id = ? AND status <> 'SUPERSEDED'", [p.kpiId]);
      const id = ids.newId();
      await tx.run("INSERT INTO kpi_targets (id, kpi_id, baseline_value, target_value, status, set_by, effective_from) VALUES (?, ?, ?, ?, 'ACTIVE', 'DAY30_RECALIBRATION', ?)",
        [id, p.kpiId, p.baseline, opts.targetOverrides?.[p.kpiId] ?? p.proposedTarget, now]);
      written.push(id);
    }
    await audit(tx, ids, time, 'KPI_DAY30_RECALIBRATION', {
      accepted: chosen.map((p) => ({ ...p, finalTarget: opts.targetOverrides?.[p.kpiId] ?? p.proposedTarget })),
      rejected: proposals.filter((p) => !chosen.includes(p)).map((p) => p.kpiId),
    });
  });
  return written;
}

// ------------------------------------------------------------------ Readiness Index (pure + DB)
export function kpiScore(spec: KpiSpec, value: number, target: number): number {
  if (spec.id === 'BO-10') return Math.min(1, Math.max(0, 0.5 + value / 100));
  if (spec.direction === 'HIGHER') return target <= 0 ? (value >= target ? 1 : 0) : Math.min(1, Math.max(0, value / target));
  if (value <= target) return 1;
  return target > 0 ? target / value : 1 / (1 + value);
}

export function readinessIndex(values: KpiValue[], targets: Partial<Record<KpiId, number>>): number | null {
  let sw = 0, s = 0;
  for (const v of values) {
    if (v.value == null || v.kpiId === 'BO-08') continue;
    const spec = KPI_SPECS[v.kpiId];
    sw += spec.weight;
    s += spec.weight * kpiScore(spec, v.value, targets[v.kpiId] ?? spec.specTarget);
  }
  return sw ? Math.round((100 * s) / sw) : null;
}

export interface ReadinessReport { window: Window; kpis: (KpiValue & { target: number; score: number | null })[]; readinessIndex: number | null; baseline: BaselineStatus }

/** War Room KPI block (trailing `days`, default 30). During the baseline the index is reported but not judged. */
export async function readinessReport(db: Db, time: TimeSource, days = 30): Promise<ReadinessReport> {
  const toIso = time.nowIso();
  const window = { fromIso: addDays(toIso, -days), toIso };
  const kpis = await computeKpis(db, window);
  const t = await currentTargets(db);
  const targets: Partial<Record<KpiId, number>> = {};
  for (const id of KPI_IDS) targets[id] = t[id]?.target_value ?? KPI_SPECS[id].specTarget;
  return {
    window,
    kpis: kpis.map((k) => ({ ...k, target: targets[k.kpiId]!, score: k.value == null ? null : kpiScore(KPI_SPECS[k.kpiId], k.value, targets[k.kpiId]!) })),
    readinessIndex: readinessIndex(kpis, targets),
    baseline: await baselineStatus(db, time),
  };
}

