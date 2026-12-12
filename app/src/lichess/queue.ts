// Global Lichess request queue (FR-LICH-06, BRD §5.2 queue rules, §3.9 non-blocking tablebase).
// - exactly one in-flight request across ALL Lichess hosts;
// - INTERACTIVE requests jump ahead of BACKGROUND ones (FIFO within a priority);
// - HTTP 429 pauses the whole queue 60 s, then 120 s, 240 s ... (exponential backoff, reset on success);
// - offline: pending work is failed (OfflineError for `send`, null for `trySend`);
// - all timing goes through the injected TimeSource + Scheduler, so tests are deterministic.
import type { Connectivity, HttpClient, HttpRequest, HttpResponse, TimeSource } from '../shared/platform';
import { systemTime } from '../shared/platform';
import { LichessTimeoutError, OfflineError, RateLimitedError } from './common';

export type Priority = 'INTERACTIVE' | 'BACKGROUND';

export interface Scheduler {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const systemScheduler: Scheduler = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>),
};

export const RATE_LIMIT_PAUSE_MS = 60_000;
export const MAX_RATE_LIMIT_PAUSE_MS = 16 * 60_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
/** After a timeout the slot is held this much longer waiting for the native call to settle (keeps single-flight honest). */
export const SLOT_GRACE_MS = 5_000;

export interface QueueOptions {
  priority?: Priority;
  timeoutMs?: number;
  /** Final synchronous eligibility check after waiting for the request slot. */
  beforeDispatch?: () => void;
}

export interface LichessQueueDeps {
  http: HttpClient;
  time?: TimeSource;
  scheduler?: Scheduler;
  connectivity?: Connectivity;
  defaultTimeoutMs?: number;
  /** BACKGROUND requests that hit 429 are retried after the pause up to this many times. */
  max429Retries?: number;
}

export interface QueueState {
  inFlight: boolean;
  pending: number;
  pausedUntilMs: number | null;
  consecutive429: number;
  /** Last known connectivity (UI: "Lichess features need internet"). */
  offline: boolean;
}

interface Item {
  req: HttpRequest;
  priority: Priority;
  timeoutMs: number;
  beforeDispatch?: () => void;
  /** trySend: resolves null instead of rejecting/waiting; its deadline starts at enqueue. */
  nullable: boolean;
  retries429: number;
  settled: boolean;
  timer?: unknown;
  resolve: (r: HttpResponse | null) => void;
  reject: (e: unknown) => void;
}

export class LichessQueue {
  private readonly http: HttpClient;
  private readonly time: TimeSource;
  private readonly scheduler: Scheduler;
  private readonly connectivity?: Connectivity;
  private readonly defaultTimeoutMs: number;
  private readonly max429Retries: number;
  private pendingQ: Item[] = [];
  private busy = false;
  private pausedUntil = 0;
  private resumeTimer: unknown = null;
  private consecutive429 = 0;
  private offline = false;

  constructor(deps: LichessQueueDeps) {
    this.http = deps.http;
    this.time = deps.time ?? systemTime;
    this.scheduler = deps.scheduler ?? systemScheduler;
    this.connectivity = deps.connectivity;
    this.defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.max429Retries = deps.max429Retries ?? 3;
  }

  get state(): QueueState {
    const now = this.time.nowMs();
    return {
      inFlight: this.busy,
      pending: this.pendingQ.length,
      pausedUntilMs: this.pausedUntil > now ? this.pausedUntil : null,
      consecutive429: this.consecutive429,
      offline: this.offline,
    };
  }

  /**
   * Queued request that waits its turn (and through 429 pauses). Rejects with OfflineError,
   * RateLimitedError (after retries) or LichessTimeoutError (timeout counted from dispatch).
   * Non-2xx statuses other than 429 are returned to the caller.
   */
  send(req: HttpRequest, opts: QueueOptions = {}): Promise<HttpResponse> {
    return new Promise<HttpResponse | null>((resolve, reject) => {
      this.enqueue({
        req, priority: opts.priority ?? 'BACKGROUND', timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
        beforeDispatch: opts.beforeDispatch,
        nullable: false, retries429: 0, settled: false, resolve, reject,
      });
    }) as Promise<HttpResponse>;
  }

  /**
   * Never-blocking request (default INTERACTIVE). Resolves null when offline, when the queue is
   * paused by a 429, on 429, on network error, or when `timeoutMs` passes (counted from enqueue,
   * so time spent waiting behind another request counts).
   */
  trySend(req: HttpRequest, opts: QueueOptions = {}): Promise<HttpResponse | null> {
    if (this.pausedUntil > this.time.nowMs()) return Promise.resolve(null);
    return new Promise<HttpResponse | null>((resolve, reject) => {
      const item: Item = {
        req, priority: opts.priority ?? 'INTERACTIVE', timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
        beforeDispatch: opts.beforeDispatch,
        nullable: true, retries429: 0, settled: false, resolve, reject,
      };
      item.timer = this.scheduler.setTimeout(() => {
        this.pendingQ = this.pendingQ.filter((p) => p !== item);
        this.settle(item, null);
      }, item.timeoutMs);
      this.enqueue(item);
    });
  }

  private enqueue(item: Item): void {
    this.insert(item, false);
    this.pump();
  }

  /** Inserts by priority: INTERACTIVE before BACKGROUND; `front` puts it first within its priority. */
  private insert(item: Item, front: boolean): void {
    const rank = (p: Priority) => (p === 'INTERACTIVE' ? 0 : 1);
    let idx: number;
    if (front) {
      idx = this.pendingQ.findIndex((p) => rank(p.priority) >= rank(item.priority));
    } else {
      idx = this.pendingQ.findIndex((p) => rank(p.priority) > rank(item.priority));
    }
    if (idx < 0) this.pendingQ.push(item); else this.pendingQ.splice(idx, 0, item);
  }

  private settle(item: Item, value: HttpResponse | null | Error): void {
    if (item.settled) return;
    item.settled = true;
    if (item.timer !== undefined) this.scheduler.clearTimeout(item.timer);
    if (value instanceof Error) {
      if (item.nullable) item.resolve(null); else item.reject(value);
    } else {
      item.resolve(value);
    }
  }

  private pump(): void {
    if (this.busy) return;
    this.pendingQ = this.pendingQ.filter((p) => !p.settled);
    if (this.pendingQ.length === 0) return;
    const now = this.time.nowMs();
    if (this.pausedUntil > now) {
      this.scheduleResume();
      return;
    }
    const item = this.pendingQ.shift()!;
    this.busy = true;
    void this.dispatch(item);
  }

  private scheduleResume(): void {
    if (this.resumeTimer !== null) return;
    const wait = Math.max(0, this.pausedUntil - this.time.nowMs());
    this.resumeTimer = this.scheduler.setTimeout(() => {
      this.resumeTimer = null;
      this.pump();
    }, wait);
  }

  private async dispatch(item: Item): Promise<void> {
    if (this.connectivity) {
      let online: boolean;
      try { online = await this.connectivity.isOnline(); } catch { online = false; }
      this.offline = !online;
      if (!online) {
        const all = [item, ...this.pendingQ];
        this.pendingQ = [];
        for (const it of all) this.settle(it, new OfflineError());
        this.busy = false;
        return;
      }
    }
    if (item.settled) { // deadline passed while checking connectivity
      this.busy = false;
      this.pump();
      return;
    }

    let released = false;
    const hardTimer = this.scheduler.setTimeout(() => release(), item.timeoutMs + SLOT_GRACE_MS);
    const release = () => {
      if (released) return;
      released = true;
      this.scheduler.clearTimeout(hardTimer);
      this.busy = false;
      this.pump();
    };
    const timeoutTimer = item.nullable
      ? null
      : this.scheduler.setTimeout(() => this.settle(item, new LichessTimeoutError(item.timeoutMs)), item.timeoutMs);
    const clearTimeoutTimer = () => { if (timeoutTimer !== null) this.scheduler.clearTimeout(timeoutTimer); };

    let res: HttpResponse;
    try {
      item.beforeDispatch?.();
      res = await this.http.request({ ...item.req, timeoutMs: item.req.timeoutMs ?? item.timeoutMs });
    } catch (e) {
      clearTimeoutTimer();
      this.settle(item, e instanceof Error ? e : new Error('Lichess network error'));
      release();
      return;
    }
    clearTimeoutTimer();
    if (res.status === 429) {
      this.on429(item);
    } else {
      this.consecutive429 = 0;
      this.settle(item, res);
    }
    release();
  }

  private on429(item: Item): void {
    this.consecutive429++;
    const pause = Math.min(RATE_LIMIT_PAUSE_MS * 2 ** (this.consecutive429 - 1), MAX_RATE_LIMIT_PAUSE_MS);
    this.pausedUntil = this.time.nowMs() + pause;
    if (!item.settled) {
      if (!item.nullable && item.priority === 'BACKGROUND' && item.retries429 < this.max429Retries) {
        item.retries429++;
        this.insert(item, true);
      } else {
        this.settle(item, new RateLimitedError());
      }
    }
    // Never make interactive (nullable) callers wait out a pause (§3.9).
    for (const p of this.pendingQ) if (p.nullable) this.settle(p, null);
    this.pendingQ = this.pendingQ.filter((p) => !p.settled);
  }
}
