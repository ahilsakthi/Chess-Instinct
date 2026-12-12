// Hand-off between the daily background Lichess import (LichessSyncWorker.kt) and the app.
//
// The worker downloads new games as NDJSON into files/lichess_staging/games-<ms>.ndjson while the app is
// closed; it never touches SQLite. On every app open, call drainStagedGames() with the LICHESS ingest
// function (one Lichess game JSON per call, idempotent on the Lichess game id). A file is deleted only
// after every line in it was ingested; if ingest throws, the file is kept and retried on the next open.
// The OAuth token stays in SecureStore: pass only its key name (tokenKey) to configureBackgroundSync().
import { LichessSync, hasNativePlugin, type LichessSyncStatus } from './plugins';
import { PermanentGameImportError } from '../lichess/common';

export interface BackgroundSyncSettings {
  enabled: boolean;
  username?: string;
  /** Name of the SecretStore entry holding the Lichess token (optional: public games need no token). */
  tokenKey?: string;
  /** Lichess "since" cursor (ms). */
  sinceMs?: number;
  /** Default true: the daily job waits for Wi-Fi / unmetered networks. */
  requireUnmetered?: boolean;
}

export interface DrainResult { files: number; games: number; keptFiles: number; quarantinedFiles: number }

export const backgroundSyncAvailable = (): boolean => hasNativePlugin('LichessSync');

export async function configureBackgroundSync(s: BackgroundSyncSettings): Promise<LichessSyncStatus | null> {
  if (!backgroundSyncAvailable()) return null;
  return LichessSync.configure(s);
}

/** After the app imported games itself, move the worker's cursor forward (never backwards). */
export async function setBackgroundSyncCursor(sinceMs: number): Promise<void> {
  if (backgroundSyncAvailable()) await LichessSync.setCursor({ sinceMs });
}

export async function getBackgroundSyncStatus(): Promise<LichessSyncStatus | null> {
  return backgroundSyncAvailable() ? LichessSync.status() : null;
}

/** FR-DATA-03: cancel the job, forget username/cursor, delete staged files. */
export async function resetBackgroundSync(): Promise<void> {
  if (backgroundSyncAvailable()) await LichessSync.reset();
}

/** Splits NDJSON text into non-empty JSON lines (exported for unit tests). */
export function splitNdjson(text: string): string[] {
  return text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
}

/** Reads a staged file page by page (native pages end on line boundaries), yielding each page's lines. */
async function* stagedLines(name: string): AsyncGenerator<string[]> {
  let offset = 0;
  for (;;) {
    const page = await LichessSync.readStaged({ name, offset });
    yield splitNdjson(page.ndjson);
    if (page.done || page.nextOffset <= offset) return;
    offset = page.nextOffset;
  }
}

export async function drainStagedGames(ingestGameJson: (line: string) => Promise<void>): Promise<DrainResult> {
  const result: DrainResult = { files: 0, games: 0, keptFiles: 0, quarantinedFiles: 0 };
  if (!backgroundSyncAvailable()) return result;
  const { files } = await LichessSync.listStaged();
  for (const f of files) {
    result.files++;
    try {
      let invalid = false;
      for await (const lines of stagedLines(f.name)) {
        for (const line of lines) {
          try { await ingestGameJson(line); result.games++; }
          catch (error) { if (error instanceof PermanentGameImportError) invalid = true; else throw error; }
        }
      }
      // Preserve the original private file before clearing the queue; malformed input is never silently discarded.
      if (invalid) { await LichessSync.quarantineStaged({ name: f.name }); result.quarantinedFiles++; }
      await LichessSync.deleteStaged({ name: f.name });
    } catch {
      result.keptFiles++; // retried on the next app open; already-ingested games are skipped by id
    }
  }
  return result;
}
