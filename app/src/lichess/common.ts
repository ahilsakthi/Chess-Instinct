// Shared helpers for the Lichess workstream (BRD §5.2, Invariant 4).
// Never log tokens: nothing in app/src/lichess writes to the console.

export const LICHESS_HOST = 'https://lichess.org';
export const EXPLORER_HOST = 'https://explorer.lichess.org';
export const TABLEBASE_HOST = 'https://tablebase.lichess.ovh';

/** SecretStore key of the OAuth access token (Invariant 4). Never SQLite / logs / backups. */
export const LICHESS_TOKEN_KEY = 'lichess_token';

export class LichessError extends Error {
  constructor(message: string) { super(message); this.name = new.target.name; }
}
/** Phone is offline: "Lichess features need internet" (Invariant 6). */
export class OfflineError extends LichessError { constructor() { super('Lichess features need internet'); } }
/** HTTP 429 (or queue paused by an earlier 429) and the request could not be retried. */
export class RateLimitedError extends LichessError { constructor() { super('Lichess rate limit: please wait a minute'); } }
export class LichessTimeoutError extends LichessError { constructor(ms: number) { super(`Lichess request timed out after ${ms} ms`); } }
/** Non-2xx response. Message carries status + path only (never headers or bodies, which may hold tokens). */
export class LichessHttpError extends LichessError {
  constructor(readonly status: number, path: string) { super(`Lichess HTTP ${status} for ${path}`); }
}
export class NotSignedInError extends LichessError { constructor() { super('Sign in with Lichess first'); } }
/** Invalid exported input is recoverable from quarantine; transport/database failures must be retried. */
export class PermanentGameImportError extends LichessError {}

/** Path part of a URL without query string (safe for error messages). */
export function safePath(url: string): string {
  const q = url.indexOf('?');
  return q >= 0 ? url.slice(0, q) : url;
}

export function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

export function formEncode(fields: Record<string, string | number | boolean | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) p.append(k, String(v));
  return p.toString();
}

export function withQuery(base: string, params: Record<string, string | number | boolean | undefined>): string {
  const q = formEncode(params);
  return q ? `${base}?${q}` : base;
}

/**
 * Normalised FEN used as cache key: board + side + castling + en-passant (no move counters),
 * matching the `fen_normalized` column convention in §4.
 */
export function normalizeFen(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  return [parts[0] ?? '', parts[1] ?? 'w', parts[2] ?? '-', parts[3] ?? '-'].join(' ');
}

/** Splits an NDJSON body into parsed objects, ignoring blank lines and keep-alive newlines. */
export function parseNdjson<T = unknown>(body: string): T[] {
  const out: T[] = [];
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (t) out.push(JSON.parse(t) as T);
  }
  return out;
}

export function isoPlusMs(nowMs: number, deltaMs: number): string {
  return new Date(nowMs + deltaMs).toISOString();
}

/** SHA-256 hex digest via WebCrypto (Android WebView and Node 22 both provide crypto.subtle). */
export async function sha256Hex(text: string): Promise<string> {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
