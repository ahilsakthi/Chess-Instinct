// Native Stockfish ↔ WASM fallback behind one interface (BRD §2.2, M1 gate:
// "killing the native engine mid-search falls back to WASM with the same FEN").
//
// - Prefers the native engine; falls back to WASM when the native factory/init fails or when the
//   native engine fails mid-search. The failed search is re-run on WASM with the SAME fen/limits
//   and the same remembered UCI options. No `ucinewgame` is sent on failover and no game state is
//   touched: the bridge is stateless with respect to the game (callers pass a FEN every time).
// - Once native has failed, the bridge stays on WASM for its lifetime (no flapping).
// - All searches are serialised: one at a time, in call order. `stop()` bypasses the queue.
// - Factories must return READY (initialised) engines, e.g. createNodeEngine / wasmEngineFactory.
import type { AnalysisProvider } from '../shared/ports';
import type { AnalysisResult, DeviceBudgets, EngineImpl, SearchLimits, UciEngine } from '../shared/types';
import type { EngineAnalysis } from './uciEngine';

/** B-26: cap engine threads at 4 on mobile to avoid battery/thermal throttling and UI contention. */
export const MAX_ENGINE_THREADS = 4;

export type EngineOptionValue = string | number | boolean;
export type EngineOptions = Record<string, EngineOptionValue>;

/** What the orchestrator/benchmark need: analysis with atomically applied UCI options. */
export interface OptionedEngine extends AnalysisProvider {
  readonly impl: EngineImpl;
  analyseWith(fen: string, limits: SearchLimits, options: EngineOptions, scope?: 'temporary-strength'): Promise<EngineAnalysis>;
}

export interface EngineBridgeDeps {
  native?: () => Promise<UciEngine>;
  wasm: () => Promise<UciEngine>;
  /** Initial UCI options (e.g. Threads/Hash from DeviceBudgets); re-applied after failover. */
  options?: EngineOptions;
  /** Optional saved DeviceBudgets applied at startup (Threads capped at 4, Hash). */
  budgets?: Pick<DeviceBudgets, 'threads' | 'hashMb'>;
  /** Observability hook (logged by the integrator). */
  onFallback?: (info: { from: EngineImpl | 'NATIVE_INIT'; error: unknown }) => void;
}

function normalizeBudgets(budgets: Pick<DeviceBudgets, 'threads' | 'hashMb'>): { threads: number; hashMb: number } {
  const threads = Number.isFinite(budgets.threads) ? Math.max(1, Math.min(MAX_ENGINE_THREADS, Math.floor(budgets.threads))) : 1;
  const hashMb = Number.isFinite(budgets.hashMb) ? Math.max(1, Math.min(256, Math.round(budgets.hashMb))) : 32;
  return { threads, hashMb };
}

export class EngineBridge implements AnalysisProvider, UciEngine, OptionedEngine {
  private engine: UciEngine | null = null;
  private onNative = false;
  private nativeFailed = false;
  private readonly desired = new Map<string, EngineOptionValue>();
  private applied = new Map<string, EngineOptionValue>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Number of failovers that happened (native→WASM or WASM restart). */
  failovers = 0;

  constructor(private readonly deps: EngineBridgeDeps) {
    if (deps.budgets) {
      const { threads, hashMb } = normalizeBudgets(deps.budgets);
      this.desired.set('Threads', threads);
      this.desired.set('Hash', hashMb);
    }
    for (const [k, v] of Object.entries(deps.options ?? {})) this.desired.set(k, v);
  }

  /** Implementation currently serving searches (null before first use / after quit). */
  get currentImpl(): EngineImpl | null { return this.engine?.impl ?? null; }

  get impl(): EngineImpl {
    return this.currentImpl ?? (this.deps.native && !this.nativeFailed ? 'STOCKFISH_NATIVE' : 'STOCKFISH_WASM');
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async applyOptions(e: UciEngine): Promise<void> {
    for (const [k, v] of this.desired) {
      if (this.applied.get(k) === v) continue;
      await e.setOption(k, v);
      this.applied.set(k, v);
    }
  }

  private async ensure(): Promise<UciEngine> {
    if (this.engine) return this.engine;
    if (this.deps.native && !this.nativeFailed) {
      try {
        const e = await this.deps.native();
        this.engine = e; this.onNative = true; this.applied = new Map();
        await this.applyOptions(e);
        return e;
      } catch (error) {
        this.nativeFailed = true; this.engine = null; this.onNative = false;
        this.deps.onFallback?.({ from: 'NATIVE_INIT', error });
      }
    }
    const e = await this.deps.wasm();
    this.engine = e; this.onNative = false; this.applied = new Map();
    await this.applyOptions(e);
    return e;
  }

  /** Runs op on the current engine; on failure fails over once and re-runs the identical op. */
  private async run<T>(op: (e: UciEngine) => Promise<T>): Promise<T> {
    const e = await this.ensure();
    try {
      return await op(e);
    } catch (error) {
      const from = e.impl;
      if (this.onNative) this.nativeFailed = true;
      this.engine = null; this.onNative = false;
      void e.quit().catch(() => undefined);
      this.failovers++;
      this.deps.onFallback?.({ from, error });
      const next = await this.ensure();
      return op(next);
    }
  }

  init(): Promise<void> { return this.enqueue(async () => { await this.ensure(); }); }

  setOption(name: string, value: EngineOptionValue): Promise<void> {
    return this.enqueue(async () => {
      this.desired.set(name, value);
      if (this.engine) await this.run((e) => this.applyOptions(e));
    });
  }

  newGame(): Promise<void> { return this.enqueue(() => this.run((e) => e.newGame())); }

  /** Applies saved DeviceBudgets (Threads capped at 4, Hash) immediately if running, or at startup before first search. */
  applyBudgets(budgets: Pick<DeviceBudgets, 'threads' | 'hashMb'>): Promise<void> {
    const { threads, hashMb } = normalizeBudgets(budgets);
    return this.enqueue(async () => {
      this.desired.set('Threads', threads);
      this.desired.set('Hash', hashMb);
      if (this.engine) await this.run((e) => this.applyOptions(e));
    });
  }

  /** Plain analysis (post-game review, coach, content) always runs at FULL strength: a Club+/Sparring game leaves
   *  UCI_LimitStrength on in the remembered options, which must never weaken later analysis. */
  analyse(fen: string, limits: SearchLimits): Promise<AnalysisResult> {
    return this.analyseWith(fen, limits, { UCI_LimitStrength: false });
  }

  /** Applies `options` (only those that changed) and searches, atomically within the queue. */
  analyseWith(fen: string, limits: SearchLimits, options: EngineOptions, scope?: 'temporary-strength'): Promise<EngineAnalysis> {
    return this.enqueue(async () => {
      const strength = scope === 'temporary-strength' ? {
        UCI_LimitStrength: this.desired.get('UCI_LimitStrength') ?? false,
        UCI_Elo: this.desired.get('UCI_Elo') ?? 1320,
        'Skill Level': this.desired.get('Skill Level') ?? 20,
      } : undefined;
      for (const [k, v] of Object.entries(options)) this.desired.set(k, v);
      try {
        return await this.run(async (e) => {
          await this.applyOptions(e);
          return (await e.analyse(fen, { ...limits, multiPv: limits.multiPv ?? 1 })) as EngineAnalysis;
        });
      } finally {
        // Restore inside the queue, including on failure. The next search flushes
        // changes before "go", avoiding extra bridge calls between identical turns.
        if (strength) for (const [name, value] of Object.entries(strength)) {
          if (name in options) this.desired.set(name, value);
        }
      }
    });
  }

  /** Interrupts the running search (it resolves early with its current result). Not queued. */
  async stop(): Promise<void> { await this.engine?.stop(); }

  quit(): Promise<void> {
    return this.enqueue(async () => {
      const e = this.engine; this.engine = null; this.onNative = false;
      await e?.quit();
    });
  }
}

/** Wraps a bare UciEngine as an OptionedEngine (tracks applied options, no failover). */
export function optioned(engine: UciEngine): OptionedEngine {
  return new EngineBridge({ wasm: async () => engine });
}
