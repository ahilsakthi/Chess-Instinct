// UciEngine (app/src/shared/types.ts) over the native StockfishPlugin / Lc0Plugin.
// The engine bridge (app/src/engine/engineBridge.ts, ENGINE) chooses between this and the WASM engine:
// when the native process crashes, every pending call rejects with NativeEngineCrashedError so the bridge
// can re-run the same FEN on stockfish.wasm without resetting or rolling back the game (BRD 6.1 item 5).
import type { AnalysisResult, EngineImpl, SearchLimits, UciEngine } from '../shared/types';
import { uciPosition } from '../engine/uciPosition';
import { collectSearchLines, parseBestMove } from '../engine/uciParse';
import { Lc0, Stockfish, hasNativePlugin, type EngineExitEvent, type NativeUciPlugin, type PluginListenerHandle } from './plugins';

export class NativeEngineCrashedError extends Error {
  readonly code = 'ENGINE_CRASHED';
  constructor(readonly exit: EngineExitEvent) {
    super(`native engine exited (code ${exit.code})`);
    this.name = 'NativeEngineCrashedError';
  }
}
export class NativeEngineUnavailableError extends Error {
  readonly code = 'ENGINE_UNAVAILABLE';
  constructor(reason: string) { super(`native engine unavailable: ${reason}`); this.name = 'NativeEngineUnavailableError'; }
}
export class NativeEngineTimeoutError extends Error {
  readonly code = 'ENGINE_TIMEOUT';
  constructor(what: string) { super(`native engine timed out waiting for ${what}`); this.name = 'NativeEngineTimeoutError'; }
}

export interface NativeEngineOptions {
  /** Which native plugin to drive. Default 'Stockfish'. */
  engine?: 'Stockfish' | 'Lc0';
  /** Lc0 only: weights file name inside files/lc0/. */
  weights?: string;
  /** Upper bound for one analyse() call; generous because device budgets cap the search itself. */
  analyseTimeoutMs?: number;
  /** Called on every native crash (before pending calls reject). */
  onCrash?: (e: EngineExitEvent) => void;
}

interface Waiter {
  pred: (l: string) => boolean;
  onLine?: (l: string) => void;
  resolve: (l: string) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export async function isNativeEngineAvailable(engine: 'Stockfish' | 'Lc0' = 'Stockfish'): Promise<boolean> {
  if (!hasNativePlugin(engine)) return false;
  try { return (await (engine === 'Lc0' ? Lc0 : Stockfish).isAvailable()).available; } catch { return false; }
}

class NativeUciEngine implements UciEngine {
  readonly impl: EngineImpl;
  private readonly plugin: NativeUciPlugin;
  private readonly handles: PluginListenerHandle[] = [];
  private waiters: Waiter[] = [];
  private options = new Map<string, string>();
  private chain: Promise<unknown> = Promise.resolve();
  private needsInit = true;
  private multiPv = 1;
  private version: string | undefined;
  private closed = false;

  constructor(private readonly opts: NativeEngineOptions) {
    const which = opts.engine ?? 'Stockfish';
    this.plugin = which === 'Lc0' ? Lc0 : Stockfish;
    this.impl = which === 'Lc0' ? 'LC0' : 'STOCKFISH_NATIVE';
  }

  async attach(): Promise<void> {
    const which = this.opts.engine ?? 'Stockfish';
    if (!hasNativePlugin(which)) throw new NativeEngineUnavailableError(`${which} plugin not in this build`);
    const a = await this.plugin.isAvailable(this.opts.weights ? { weights: this.opts.weights } : undefined);
    if (!a.available) throw new NativeEngineUnavailableError(a.reason ?? 'unknown');
    this.handles.push(await this.plugin.addListener('output', (e) => this.onLines(e.lines)));
    this.handles.push(await this.plugin.addListener('exit', (e) => this.onExit(e)));
    this.handles.push(await this.plugin.addListener('restarted', () => { this.needsInit = true; }));
  }

  // ---- line plumbing ---------------------------------------------------------------------------
  private onLines(lines: string[]): void {
    for (const line of lines) {
      if (line.startsWith('id name ')) this.version = line.slice(8).trim();
      for (const w of [...this.waiters]) {
        w.onLine?.(line);
        if (w.pred(line)) { this.drop(w); w.resolve(line); }
      }
    }
  }

  private onExit(e: EngineExitEvent): void {
    this.needsInit = true;
    if (!e.crashed) return;
    this.opts.onCrash?.(e);
    const err = new NativeEngineCrashedError(e);
    for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.reject(err); }
  }

  private drop(w: Waiter): void {
    clearTimeout(w.timer);
    this.waiters = this.waiters.filter((x) => x !== w);
  }

  private async sendAndWait(command: string, what: string, pred: (l: string) => boolean, timeoutMs: number, onLine?: (l: string) => void): Promise<string> {
    let waiter: Waiter | undefined;
    const response = new Promise<string>((resolve, reject) => {
      const w: Waiter = {
        pred, onLine, resolve, reject,
        timer: setTimeout(() => { this.drop(w); reject(new NativeEngineTimeoutError(what)); }, timeoutMs),
      };
      waiter = w;
      this.waiters.push(w);
    });
    try {
      const [line] = await Promise.all([response, this.send(command)]);
      return line;
    } finally {
      if (waiter) this.drop(waiter);
    }
  }

  private async send(command: string): Promise<void> {
    await this.plugin.send({ command });
  }

  /** Serialises operations; stop() deliberately bypasses this so it can interrupt a running search. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async ensureReady(): Promise<void> {
    if (this.closed) throw new NativeEngineUnavailableError('engine was quit');
    if (!this.needsInit) return;
    await this.plugin.start(this.opts.weights ? { weights: this.opts.weights } : undefined);
    await this.sendAndWait('uci', 'uciok', (l) => l === 'uciok', 20_000);
    // Re-apply options after a restart (the new process has default settings).
    for (const [name, value] of this.options) await this.send(`setoption name ${name} value ${value}`);
    await this.isReady();
    this.needsInit = false;
  }

  private async isReady(): Promise<void> {
    await this.sendAndWait('isready', 'readyok', (l) => l === 'readyok', 20_000);
  }

  // ---- UciEngine -------------------------------------------------------------------------------
  init(): Promise<void> {
    return this.run(() => this.ensureReady());
  }

  setOption(name: string, value: string | number | boolean): Promise<void> {
    return this.run(async () => {
      const v = String(value);
      this.options.set(name, v);
      if (name === 'MultiPV') this.multiPv = Number(v);
      await this.ensureReady();
      await this.send(`setoption name ${name} value ${v}`);
      await this.isReady();
    });
  }

  newGame(): Promise<void> {
    return this.run(async () => {
      await this.ensureReady();
      await this.send('ucinewgame');
      await this.isReady();
    });
  }

  analyse(fen: string, limits: SearchLimits): Promise<AnalysisResult> {
    return this.run(async () => {
      const position = uciPosition(fen, limits.history);
      await this.ensureReady();
      const mpv = limits.multiPv ?? this.multiPv;
      if (mpv !== this.multiPv) {
        this.options.set('MultiPV', String(mpv));
        this.multiPv = mpv;
        await this.send(`setoption name MultiPV value ${mpv}`);
        await this.isReady();
      }
      const search = collectSearchLines(mpv);
      const parts = ['go'];
      if (limits.depth) parts.push('depth', String(limits.depth));
      if (limits.movetimeMs) parts.push('movetime', String(limits.movetimeMs));
      if (limits.nodes) parts.push('nodes', String(limits.nodes));
      if (parts.length === 1) parts.push('depth', '12');
      const last = await this.sendAndWait(`${position.command}\n${parts.join(' ')}`, 'bestmove',
        (l) => l.startsWith('bestmove'), this.opts.analyseTimeoutMs ?? 10 * 60_000, search.add);
      return { fen, ...search.result(), engine: this.impl, engineVersion: this.version, bestMove: parseBestMove(last) ?? null, ...(position.key ? { historyKey: position.key } : {}) };
    });
  }

  async stop(): Promise<void> {
    await this.plugin.stop();
  }

  async quit(): Promise<void> {
    this.closed = true;
    try { await this.plugin.quit(); } finally {
      for (const h of this.handles.splice(0)) await h.remove();
      for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.reject(new NativeEngineUnavailableError('engine was quit')); }
    }
  }
}

/** Creates and initialises a native UCI engine. Throws NativeEngineUnavailableError when not usable. */
export async function createNativeEngine(opts: NativeEngineOptions = {}): Promise<UciEngine> {
  const eng = new NativeUciEngine(opts);
  await eng.attach();
  await eng.init();
  return eng;
}
