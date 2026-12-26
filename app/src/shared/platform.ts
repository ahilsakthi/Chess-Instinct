// Platform abstractions. Production adapters (Capacitor) and test adapters (Node/sql.js/mocks)
// both implement these, so domain code never imports Capacitor directly.

/** Async SQLite access. Production: @capacitor-community/sqlite. Tests: sql.js (app/src/data/sqljsDb.ts). */
export interface Db {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  /** Optional native fast path, exposed only on the active transaction handle. */
  runBatch?(statements: Array<{ statement: string; values: unknown[] }>): Promise<void>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  /**
   * Runs fn inside BEGIN/COMMIT; ROLLBACK on throw. Use the supplied tx for EVERY operation in fn,
   * including repositories/helpers. Operations on the outer Db wait for the transaction to finish.
   * Nested tx.transaction calls join that scope; a tx handle is invalid after fn finishes.
   */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  /** Exclusive connection lease without BEGIN, for WAL checkpoint/export plus matching metadata. Use only locked within fn. */
  exclusive<T>(fn: (locked: Db) => Promise<T>): Promise<T>;
  /** Raw bytes of the whole database file (backup). */
  exportBytes(): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}
/** Production: CapacitorHttp (native, no CORS). Tests: mock. */
export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>;
}

/** Production: Android Keystore-backed secure storage. Never SQLite, never backups (Invariant 4). */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

/** Injectable time source for deterministic tests. */
export interface TimeSource {
  nowMs(): number;
  nowIso(): string;
}
export const systemTime: TimeSource = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
};

export interface IdSource { newId(): string; }
/** RFC 4122 v4 id. crypto.randomUUID() needs Chrome 92+, so older Android WebViews build it from getRandomValues. */
export function uuidV4(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export const cryptoIds: IdSource = { newId: () => uuidV4() };

/** Optional connectivity probe used to pause Lichess features offline. */
export interface Connectivity { isOnline(): Promise<boolean>; }

/**
 * Long-lived NDJSON GET (Lichess Board API game streams). The HttpClient returns whole bodies only, so the platform
 * provides a streaming implementation. Game streams are exempt from the single-flight Lichess queue.
 */
export interface LineStream { close(): void; readonly done: Promise<void>; }
export interface NdjsonStreamClient { open(req: HttpRequest, onLine: (line: string) => void): LineStream; }
