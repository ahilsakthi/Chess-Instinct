// Generic UCI driver over any line transport (Web Worker, native Capacitor plugin, child process).
// ANDROID can wrap the native Stockfish plugin as a UciTransport and pass
// `() => Promise.resolve(createUciEngine(transport, 'STOCKFISH_NATIVE'))` to EngineBridge.
import type { AnalysisResult, EngineImpl, SearchLimits, UciEngine } from '../shared/types';
import { collectSearchLines, parseBestMove } from './uciParse';
import { uciPosition } from './uciPosition';

/** Kept as an alias: `bestMove` / `nodes` now live on the shared AnalysisResult. */
export type EngineAnalysis = AnalysisResult;

export interface UciTransport {
  send(cmd: string): void;
  /** Registers the single line consumer (one UCI line per call; transport splits on newlines). */
  onLine(cb: (line: string) => void): void;
  /** Registers a fatal-error consumer (worker error, process exit, plugin crash). */
  onFatal(cb: (err: Error) => void): void;
  close(): void;
}

export interface UciEngineOptions { engineVersion?: string; timeoutMs?: number }

/** Builds a UciEngine on top of a transport. The returned engine is NOT initialised (call init()). */
export function createUciEngine(transport: UciTransport, impl: EngineImpl, opts: UciEngineOptions = {}): UciEngine {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const backlog: string[] = [];
  let waiter: { pred: (l: string) => boolean; onLine?: (l: string) => void; resolve: (l: string) => void; reject: (e: Error) => void } | null = null;
  let dead: Error | null = null;
  let version = opts.engineVersion;
  let multiPv = 1;
  let abandonedSearches = 0;

  const deliver = (l: string) => {
    if (dead) return;
    if (l.startsWith('id name ')) version ??= l.slice(8);
    if (abandonedSearches > 0) {
      if (l.startsWith('bestmove')) { abandonedSearches--; return; }
      if (l.startsWith('info')) return;
    }
    if (!waiter) { backlog.push(l); return; }
    const w = waiter;
    w.onLine?.(l);
    if (w.pred(l)) { waiter = null; w.resolve(l); }
  };
  transport.onLine((raw) => { for (const part of raw.split('\n')) { const l = part.trim(); if (l) deliver(l); } });
  transport.onFatal((err) => {
    dead ??= err;
    const w = waiter; waiter = null;
    w?.reject(err);
  });

  const send = (cmd: string) => { if (dead) throw dead; transport.send(cmd); };
  const waitFor = (pred: (l: string) => boolean, onLine?: (l: string) => void, isSearch = false) =>
    new Promise<string>((resolve, reject) => {
      if (dead) { reject(dead); return; }
      while (backlog.length) {
        const l = backlog.shift()!;
        if (abandonedSearches > 0) {
          if (l.startsWith('bestmove')) { abandonedSearches--; continue; }
          if (l.startsWith('info')) continue;
        }
        onLine?.(l);
        if (pred(l)) { resolve(l); return; }
      }
      const to = setTimeout(() => {
        waiter = null;
        if (isSearch) abandonedSearches++;
        try { if (!dead) transport.send('stop'); } catch { /* best-effort */ }
        reject(new Error('engine timeout'));
      }, timeoutMs);
      waiter = {
        pred, onLine,
        resolve: (l) => { clearTimeout(to); resolve(l); },
        reject: (e) => { clearTimeout(to); reject(e); },
      };
    });
  const ready = async () => { send('isready'); await waitFor((l) => l === 'readyok'); };

  const eng: UciEngine = {
    impl,
    async init() { send('uci'); await waitFor((l) => l === 'uciok'); await ready(); },
    async setOption(name, value) {
      send(`setoption name ${name} value ${value}`);
      await ready();
      if (name === 'MultiPV') {
        const n = Number(value);
        if (Number.isFinite(n) && n >= 1) multiPv = Math.floor(n);
      }
    },
    async newGame() { send('ucinewgame'); await ready(); },
    async analyse(fen: string, limits: SearchLimits): Promise<EngineAnalysis> {
      const position = uciPosition(fen, limits.history);
      const mpv = limits.multiPv ?? 1;
      if (mpv !== multiPv) await eng.setOption('MultiPV', mpv);
      const search = collectSearchLines(mpv);
      send(position.command);
      const parts = ['go'];
      if (limits.depth) parts.push('depth', String(limits.depth));
      if (limits.movetimeMs) parts.push('movetime', String(limits.movetimeMs));
      if (limits.nodes) parts.push('nodes', String(limits.nodes));
      if (parts.length === 1) parts.push('depth', '12');
      send(parts.join(' '));
      const last = await waitFor((line) => line.startsWith('bestmove'), search.add, true);
      return { fen, ...search.result(), engine: impl, engineVersion: version, bestMove: parseBestMove(last) ?? null, ...(position.key ? { historyKey: position.key } : {}) };
    },
    async stop() { if (!dead) transport.send('stop'); },
    async quit() {
      const wasDead = !!dead;
      dead ??= new Error('engine quit');
      const w = waiter; waiter = null;
      w?.reject(dead);
      try { if (!wasDead) transport.send('quit'); } finally { transport.close(); }
    },
  };
  return eng;
}
