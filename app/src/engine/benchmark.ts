// First-run device benchmark → DeviceBudgets (BRD §3.8, §3.9, FR-PLAY-03).
// A timed fixed-node search measures NPS; per-mode limits are derived from it.
// EVERY number in this file is PROPOSED (BRD marks the benchmark and thresholds as proposals);
// recalibrate on real phones in the M8 smoke test.
import type { TimeSource } from '../shared/platform';
import { systemTime } from '../shared/platform';
import type { DeviceBudgets, GameMode, SearchLimits } from '../shared/types';
import type { OptionedEngine } from './engineBridge';

/** PROPOSED: a mid-range arm64 phone running native SF19 single-thread ≈ 1 Mnps. */
export const REFERENCE_NPS = 1_000_000;
/** PROPOSED: Lc0 switch rule (§3.9): one Maia/Lc0 move at the Sparring setting ≤ 3000 ms + memory OK. */
export const LC0_MAX_MOVE_MS = 3000;
/** PROPOSED: balanced Queen's-Gambit-style middlegame benchmark position. */
export const BENCH_FEN = 'r1bq1rk1/pp2bppp/2n1pn2/2pp4/2PP4/2N1PN2/PP2BPPP/R1BQ1RK1 w - - 0 8';

export interface Lc0ProbeResult { moveTimeMs: number; memoryOk: boolean }

export interface BenchmarkOptions {
  /** Fixed node count for the timed search (PROPOSED 2,000,000 ≈ 2 s at reference speed; ~10 s budget total on slow phones). */
  nodes?: number;
  /** Hard time cap for the timed search (PROPOSED 10 s, BRD "~10-second benchmark"). */
  maxMs?: number;
  fen?: string;
  /** Logical cores available to the engine (e.g. from the native plugin); default 1. */
  cores?: number;
  /** Device RAM in GB (D-19 minimum 4). */
  deviceMemoryGb?: number;
  /** Times one Maia/Lc0 move at the Sparring setting; null/throw → Lc0 stays off. */
  lc0Probe?: () => Promise<Lc0ProbeResult | null>;
  time?: TimeSource;
}

/** PROPOSED depth curve: 16 at reference speed, +4 per doubling of speed. */
function depthFor(nps: number, base: number, min: number, max: number): number {
  const f = Math.max(nps, 1) / REFERENCE_NPS;
  return Math.max(min, Math.min(max, Math.round(base + 4 * Math.log2(f))));
}

/** Derives per-mode budgets from a measured NPS (pure; exported for tests). All values PROPOSED. */
export function budgetsFromNps(nps: number): DeviceBudgets['perMode'] {
  const play: SearchLimits = { movetimeMs: 2000, depth: depthFor(nps, 18, 10, 24) };
  const perMode: DeviceBudgets['perMode'] = {
    ANALYSIS: { movetimeMs: 3000, depth: depthFor(nps, 18, 12, 24) },        // background, foreground service
    COACH_LIVE: { movetimeMs: 1500, depth: depthFor(nps, 16, 10, 20) },      // NFR-PERF ≤ ~1.5 s analysis
    NIGHTMARE: { movetimeMs: 10000, depth: depthFor(nps, 18, 8, 20) },       // ≈5 candidate searches/move
  };
  const playModes: GameMode[] = ['SPARRING', 'TORTURE', 'BRIDGE', 'FATIGUE', 'CALIBRATION', 'CHAOS', 'LINE_TEST', 'SWINDLE', 'CONVERSION'];
  for (const m of playModes) perMode[m] = { ...play };
  perMode.COACHING = { movetimeMs: 1500, depth: depthFor(nps, 16, 10, 20) };
  perMode.ENDGAME = { movetimeMs: 1500, depth: depthFor(nps, 18, 10, 24) };
  return perMode;
}

/** PROPOSED hash sizing: 16 MB per GB of RAM above 2 GB, clamped 16..256 MB. */
export function hashForMemory(gb: number): number {
  if (!Number.isFinite(gb)) return 32; // D-19 4 GB default
  return Math.max(16, Math.min(256, Math.round((gb - 2) * 16)));
}

export async function runBenchmark(engine: OptionedEngine, opts: BenchmarkOptions = {}): Promise<DeviceBudgets> {
  const time = opts.time ?? systemTime;
  const nodes = opts.nodes ?? 2_000_000;
  const rawCores = opts.cores ?? 1;
  const cores = Number.isFinite(rawCores) ? Math.max(1, Math.floor(rawCores)) : 1;
  // PROPOSED: leave one core for the UI thread on phones with ≥ 4 cores; cap at 4 (B-26).
  const threads = Math.min(4, cores >= 4 ? cores - 1 : 1);
  const hashMb = hashForMemory(opts.deviceMemoryGb ?? 4);
  const maxMs = opts.maxMs ?? 10_000;
  const t0 = time.nowMs();
  // B-26: always measure single-threaded (Threads: 1) so re-running the benchmark never double-counts threads.
  const res = await engine.analyseWith(opts.fen ?? BENCH_FEN, { nodes, movetimeMs: maxMs, multiPv: 1 },
    { UCI_LimitStrength: false, Threads: 1 });
  const elapsed = Math.max(1, time.nowMs() - t0);
  const hasNodes = typeof res.nodes === 'number' && Number.isFinite(res.nodes) && res.nodes >= 0;
  const searched = hasNodes ? res.nodes! : (elapsed >= maxMs ? 0 : nodes);
  const nps1 = (searched * 1000) / elapsed;
  // Single-threaded WASM never scales across CPU cores; only native multi-thread scales (0.7 efficiency per extra thread).
  const scale = res.engine === 'STOCKFISH_NATIVE' ? 1 + 0.7 * (threads - 1) : 1;
  const nps = Math.round(nps1 * scale);

  let lc0Enabled = false;
  if (opts.lc0Probe) {
    try {
      const p = await opts.lc0Probe();
      lc0Enabled = !!p && p.memoryOk && p.moveTimeMs <= LC0_MAX_MOVE_MS;
    } catch { lc0Enabled = false; }
  }
  return { perMode: budgetsFromNps(nps), threads, hashMb, lc0Enabled, benchmarkNps: nps, measuredAt: time.nowIso() };
}
