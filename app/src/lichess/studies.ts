// Repertoire ↔ Lichess Studies sync (FR-LICH-08, FR-OPEN-11) and annotated-game push (FR-LICH-10).
// Conflicts are surfaced, never auto-overwritten: a push over remote changes needs force=true
// ("keep mine"), and pulled PGN is only handed to the caller, who applies it and calls confirmPull.
//
// ENDPOINTS FROM MEMORY — verify against https://lichess.org/api docs in CI:
//   GET    /api/study/{studyId}.pgn                 export all chapters (Bearer for private studies)
//   POST   /api/study/{studyId}/import-pgn          form: pgn, name, orientation, variant → { chapters: [{ id, name }] }
//   DELETE /api/study/{studyId}/{chapterId}         delete a chapter
import { ChildNode, defaultGame, emptyHeaders, makePgn, parsePgn, type Game, type Node, type PgnNodeData } from 'chessops/pgn';
import type { Db, IdSource, TimeSource } from '../shared/platform';
import { cryptoIds, systemTime } from '../shared/platform';
import { LICHESS_HOST, LichessError, LichessHttpError, NotSignedInError, bearer, formEncode, safePath, sha256Hex } from './common';
import type { LichessQueue } from './queue';

export type SyncState = 'IN_SYNC' | 'LOCAL_AHEAD' | 'REMOTE_AHEAD' | 'CONFLICT';

export const STUDY_PGN_URL = (studyId: string) => `${LICHESS_HOST}/api/study/${encodeURIComponent(studyId)}.pgn`;
export const STUDY_IMPORT_URL = (studyId: string) => `${LICHESS_HOST}/api/study/${encodeURIComponent(studyId)}/import-pgn`;
export const STUDY_CHAPTER_URL = (studyId: string, chapterId: string) =>
  `${LICHESS_HOST}/api/study/${encodeURIComponent(studyId)}/${encodeURIComponent(chapterId)}`;

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/** chapter_map JSON layout (column is a free-form JSON object). */
export interface ChapterMap {
  chapters: Record<string, string>; remoteHash: string | null;
  pending?: { version: number; chapters?: Record<string, string>; deleteIds: string[]; expectedHash?: string };
}

export class StudySyncConflictError extends LichessError {
  constructor(readonly state: SyncState) { super(`Study and repertoire both changed (${state}); choose which to keep`); }
}

/**
 * Pure 3-way state: local changed = repertoire.version moved past the version last synced;
 * remote changed = study content hash differs from the hash recorded at last sync.
 * Without a sync record both non-empty sides count as a CONFLICT (no common base).
 */
export function computeSyncState(p: {
  localVersion: number; localEmpty: boolean; remoteHash: string; remoteEmpty: boolean;
  record: { repertoireVersion: number; remoteHash: string | null } | null;
}): SyncState {
  if (!p.record || p.record.remoteHash === null) {
    if (p.localEmpty && p.remoteEmpty) return 'IN_SYNC';
    if (p.remoteEmpty) return 'LOCAL_AHEAD';
    if (p.localEmpty) return 'REMOTE_AHEAD';
    return 'CONFLICT';
  }
  const localChanged = p.localVersion > p.record.repertoireVersion;
  const remoteChanged = p.record.remoteHash !== p.remoteHash;
  if (localChanged && remoteChanged) return 'CONFLICT';
  if (localChanged) return 'LOCAL_AHEAD';
  if (remoteChanged) return 'REMOTE_AHEAD';
  return 'IN_SYNC';
}

/** Hash of the study's move trees + comments, ignoring headers Lichess rewrites (dates, URLs, annotator). */
export async function studyContentHash(pgn: string): Promise<{ hash: string; empty: boolean }> {
  const games = parsePgn(pgn);
  const parts = games
    .map((g) => {
      const headers = emptyHeaders();
      // Setup/variant changes alter the position even if the SAN text happens to remain identical.
      for (const key of ['FEN','SetUp','Variant']) { const value=g.headers.get(key);if(value) headers.set(key,value); }
      return makePgn({ headers,moves: g.moves,comments: g.comments }).trim();
    })
    .filter((s) => s !== '' && s !== '*');
  return { hash: await sha256Hex(parts.join('\n\n')), empty: parts.length === 0 };
}

interface NodeRow { id: string; parent_id: string | null; fen_before: string; san: string; ply: number; notes: string | null; }

/** Builds a PGN (with variations) from repertoire_nodes. Mainline = first-inserted child. */
export async function repertoireToPgn(db: Db, repertoireId: string): Promise<{ pgn: string; empty: boolean; name: string; color: 'WHITE' | 'BLACK' }> {
  const rep = await db.get<{ name: string; color: 'WHITE' | 'BLACK' }>('SELECT name, color FROM repertoires WHERE id = ?', [repertoireId]);
  if (!rep) throw new LichessError('Unknown repertoire');
  const rows = await db.all<NodeRow>(
    'SELECT id, parent_id, fen_before, san, ply, notes FROM repertoire_nodes WHERE repertoire_id = ? ORDER BY ply, rowid', [repertoireId]);
  const game: Game<PgnNodeData> = defaultGame<PgnNodeData>(emptyHeaders);
  const headers = game.headers;
  headers.set('Event', rep.name);
  const byId = new Map<string, Node<PgnNodeData>>();
  const roots = rows.filter((r) => r.parent_id === null);
  if (roots[0] && roots[0].fen_before !== START_FEN) { headers.set('FEN', roots[0].fen_before); headers.set('SetUp', '1'); }
  for (const r of rows) {
    const parent = r.parent_id === null ? game.moves : byId.get(r.parent_id);
    if (!parent) continue; // orphan (parent deleted) — skip
    const node = new ChildNode<PgnNodeData>({ san: r.san, comments: r.notes ? [r.notes] : undefined });
    parent.children.push(node);
    byId.set(r.id, node);
  }
  return { pgn: makePgn(game), empty: rows.length === 0, name: rep.name, color: rep.color };
}

export interface LichessStudiesDeps {
  queue: LichessQueue;
  db: Db;
  getToken: () => Promise<string | null>;
  time?: TimeSource;
  ids?: IdSource;
}

interface RecordRow { id: string; repertoire_version: number; chapter_map: string; sync_state: SyncState; }

export interface SyncStatus {
  state: SyncState;
  remotePgn: string;
  remoteHash: string;
  localVersion: number;
}

export class LichessStudies {
  private readonly time: TimeSource;
  private readonly ids: IdSource;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private mutate<T>(work: () => Promise<T>): Promise<T> { const run=this.mutationQueue.then(work,work);this.mutationQueue=run.catch(() => undefined);return run; }
  constructor(private readonly deps: LichessStudiesDeps) {
    this.time = deps.time ?? systemTime;
    this.ids = deps.ids ?? cryptoIds;
  }

  private async token(): Promise<string> {
    const t = await this.deps.getToken();
    if (!t) throw new NotSignedInError();
    return t;
  }

  async fetchStudyPgn(studyId: string): Promise<string> {
    const url = STUDY_PGN_URL(studyId);
    const res = await this.deps.queue.send({ method: 'GET', url, headers: { ...bearer(await this.token()), Accept: 'application/x-chess-pgn' } },
      { priority: 'INTERACTIVE' });
    if (res.status !== 200) throw new LichessHttpError(res.status, safePath(url));
    return res.body;
  }

  /** Imports PGN (one chapter per game) into a study. Returns the created chapter ids. */
  async importPgnToStudy(studyId: string, pgn: string, opts: { name?: string; orientation?: 'white' | 'black' } = {}): Promise<Array<{ id: string; name: string }>> {
    const url = STUDY_IMPORT_URL(studyId);
    const res = await this.deps.queue.send({
      method: 'POST', url,
      headers: { ...bearer(await this.token()), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: formEncode({ pgn, name: opts.name, orientation: opts.orientation, variant: 'standard' }),
    }, { priority: 'INTERACTIVE' });
    if (res.status !== 200) throw new LichessHttpError(res.status, safePath(url));
    const json = JSON.parse(res.body || '{}') as { chapters?: Array<{ id: string; name: string }> };
    return json.chapters ?? [];
  }

  async deleteChapter(studyId: string, chapterId: string): Promise<void> {
    const url = STUDY_CHAPTER_URL(studyId, chapterId);
    const res = await this.deps.queue.send({ method: 'DELETE', url, headers: bearer(await this.token()) }, { priority: 'INTERACTIVE' });
    if (res.status >= 300 && res.status !== 404) throw new LichessHttpError(res.status, safePath(url));
  }

  private async record(repertoireId: string, studyId: string): Promise<(RecordRow & { map: ChapterMap }) | null> {
    const row = await this.deps.db.get<RecordRow>(
      'SELECT id, repertoire_version, chapter_map, sync_state FROM study_sync_records WHERE repertoire_id = ? AND lichess_study_id = ? LIMIT 1',
      [repertoireId, studyId]);
    if (!row) return null;
    const raw = JSON.parse(row.chapter_map) as Partial<ChapterMap>;
    return { ...row, map: { chapters: raw.chapters ?? {}, remoteHash: raw.remoteHash ?? null, ...(raw.pending ? { pending: raw.pending } : {}) } };
  }

  private async saveRecord(repertoireId: string, studyId: string, fields: {
    state: SyncState; repertoireVersion?: number; map?: ChapterMap; pushed?: boolean; pulled?: boolean;
  }): Promise<void> {
    const now = this.time.nowIso();
    const existing = await this.record(repertoireId, studyId);
    if (!existing) {
      await this.deps.db.run(
        `INSERT INTO study_sync_records (id, repertoire_id, repertoire_version, lichess_study_id, chapter_map, last_push_at, last_pull_at, sync_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [this.ids.newId(), repertoireId, fields.repertoireVersion ?? 0, studyId, JSON.stringify(fields.map ?? { chapters: {}, remoteHash: null }),
          fields.pushed ? now : null, fields.pulled ? now : null, fields.state]);
      return;
    }
    await this.deps.db.run(
      `UPDATE study_sync_records SET sync_state = ?, repertoire_version = ?, chapter_map = ?,
         last_push_at = CASE WHEN ? THEN ? ELSE last_push_at END, last_pull_at = CASE WHEN ? THEN ? ELSE last_pull_at END
       WHERE id = ?`,
      [fields.state, fields.repertoireVersion ?? existing.repertoire_version, JSON.stringify(fields.map ?? existing.map),
        fields.pushed ? 1 : 0, now, fields.pulled ? 1 : 0, now, existing.id]);
  }

  /** Fetches the study, computes the state and records it (without changing the sync base). */
  async getSyncStatus(repertoireId: string, studyId: string): Promise<SyncStatus> {
    return this.mutate(() => this.syncStatusImpl(repertoireId,studyId));
  }
  private async syncStatusImpl(repertoireId: string, studyId: string): Promise<SyncStatus> {
    const local = await repertoireToPgn(this.deps.db, repertoireId);
    const ver = await this.deps.db.get<{ version: number }>('SELECT version FROM repertoires WHERE id = ?', [repertoireId]);
    const remotePgn = await this.fetchStudyPgn(studyId);
    const remote = await studyContentHash(remotePgn);
    const rec = await this.record(repertoireId, studyId);
    const state = computeSyncState({
      localVersion: ver!.version, localEmpty: local.empty, remoteHash: remote.hash, remoteEmpty: remote.empty,
      record: rec ? { repertoireVersion: rec.repertoire_version, remoteHash: rec.map.remoteHash } : null,
    });
    if (rec) await this.saveRecord(repertoireId, studyId, { state });
    else if (state === 'CONFLICT') await this.saveRecord(repertoireId, studyId, { state, repertoireVersion: 0 });
    return { state, remotePgn, remoteHash: remote.hash, localVersion: ver!.version };
  }

  /**
   * Pushes the repertoire as new chapters, then removes the chapters this app created last time.
   * REMOTE_AHEAD / CONFLICT are refused unless force=true (explicit "keep my repertoire").
   */
  async pushRepertoire(repertoireId: string, studyId: string, opts: { force?: boolean } = {}): Promise<{ pushed: boolean; state: SyncState }> {
    return this.mutate(() => this.pushRepertoireImpl(repertoireId,studyId,opts));
  }
  private async pushRepertoireImpl(repertoireId: string, studyId: string, opts: { force?: boolean }): Promise<{ pushed: boolean; state: SyncState }> {
    // A durable mutation journal survives failure after import but before old-chapter cleanup. Never repeat
    // an uncertain POST: Lichess has no idempotency-key contract for chapter import.
    const existing = await this.record(repertoireId, studyId);
    if (existing?.map.pending) return this.finishPendingPush(repertoireId, studyId, existing.map, !!opts.force);
    const status = await this.syncStatusImpl(repertoireId, studyId);
    if (status.state === 'IN_SYNC') return { pushed: false, state: 'IN_SYNC' };
    if ((status.state === 'CONFLICT' || status.state === 'REMOTE_AHEAD') && !opts.force) throw new StudySyncConflictError(status.state);
    const local = await repertoireToPgn(this.deps.db, repertoireId);
    const rec = await this.record(repertoireId, studyId);
    const map: ChapterMap = { chapters: rec?.map.chapters ?? {}, remoteHash: rec?.map.remoteHash ?? null,
      pending: { version: status.localVersion, deleteIds: Object.values(rec?.map.chapters ?? {}) } };
    await this.saveRecord(repertoireId, studyId, { state: status.state, map });
    const created = await this.importPgnToStudy(studyId, local.pgn, { name: local.name, orientation: local.color === 'WHITE' ? 'white' : 'black' });
    if (!created.length || created.some((chapter) => !chapter.id || !chapter.name)) throw new LichessError('Study upload returned no valid chapter IDs; review the study before retrying');
    map.pending!.chapters = Object.fromEntries(created.map((chapter) => [chapter.name, chapter.id]));
    await this.saveRecord(repertoireId, studyId, { state: 'LOCAL_AHEAD', map });
    map.pending!.expectedHash = (await studyContentHash(await this.fetchStudyPgn(studyId))).hash;
    await this.saveRecord(repertoireId, studyId, { state: 'LOCAL_AHEAD', map });
    return this.finishPendingPush(repertoireId, studyId, map, false);
  }

  private async finishPendingPush(repertoireId: string, studyId: string, map: ChapterMap, force: boolean): Promise<{ pushed: boolean; state: SyncState }> {
    const pending = map.pending!;
    if (!pending.chapters) throw new LichessError('An earlier study upload has an uncertain result. Review the study before starting another upload.');
    const before = await studyContentHash(await this.fetchStudyPgn(studyId));
    if ((!pending.expectedHash || pending.expectedHash !== before.hash) && !force) throw new StudySyncConflictError('CONFLICT');
    for (const oldId of [...pending.deleteIds]) {
      if (!Object.values(pending.chapters).includes(oldId)) await this.deleteChapter(studyId, oldId);
      pending.deleteIds = pending.deleteIds.filter((id) => id !== oldId);
      // Persist IDs before the next fetch: a lost fetch never causes another import.
      pending.expectedHash = undefined;
      await this.saveRecord(repertoireId, studyId, { state: 'LOCAL_AHEAD', map });
      pending.expectedHash = (await studyContentHash(await this.fetchStudyPgn(studyId))).hash;
      await this.saveRecord(repertoireId, studyId, { state: 'LOCAL_AHEAD', map });
    }
    const after = await studyContentHash(await this.fetchStudyPgn(studyId));
    if (pending.expectedHash && pending.expectedHash !== after.hash && !force) throw new StudySyncConflictError('CONFLICT');
    await this.saveRecord(repertoireId, studyId, { state: 'IN_SYNC', repertoireVersion: pending.version,
      map: { chapters: pending.chapters, remoteHash: after.hash }, pushed: true });
    return { pushed: true, state: 'IN_SYNC' };
  }

  /**
   * Returns the study PGN for the caller (TRAINING/DATA) to merge into the repertoire. Never writes
   * repertoire nodes. canApply is false for LOCAL_AHEAD/CONFLICT unless the user explicitly chooses
   * "take Lichess version".
   */
  async pullStudy(repertoireId: string, studyId: string): Promise<SyncStatus & { canApply: boolean }> {
    const status = await this.getSyncStatus(repertoireId, studyId);
    return { ...status, canApply: status.state === 'REMOTE_AHEAD' || status.state === 'IN_SYNC' };
  }

  /** Called after the pulled PGN was applied locally; `appliedVersion` = repertoires.version after the merge. */
  async confirmPull(repertoireId: string, studyId: string, remoteHash: string, appliedVersion: number): Promise<void> {
    return this.mutate(() => this.confirmPullImpl(repertoireId,studyId,remoteHash,appliedVersion));
  }
  private async confirmPullImpl(repertoireId: string, studyId: string, remoteHash: string, appliedVersion: number): Promise<void> {
    const rec = await this.record(repertoireId, studyId);
    await this.saveRecord(repertoireId, studyId, {
      state: 'IN_SYNC', repertoireVersion: appliedVersion, map: { chapters: rec?.map.chapters ?? {}, remoteHash }, pulled: true,
    });
  }

  /** FR-LICH-10: push one annotated game into a study as a new chapter. */
  async pushGamePgn(studyId: string, pgn: string, name: string, orientation?: 'white' | 'black'): Promise<string | null> {
    return this.mutate(() => this.pushGamePgnImpl(studyId,pgn,name,orientation));
  }
  private async pushGamePgnImpl(studyId: string, pgn: string, name: string, orientation?: 'white' | 'black'): Promise<string | null> {
    const beforePgn = await this.fetchStudyPgn(studyId);
    const before = await studyContentHash(beforePgn);
    const created = await this.importPgnToStudy(studyId, pgn, { name, orientation });
    const after = await studyContentHash(await this.fetchStudyPgn(studyId));
    const expected = await studyContentHash(`${beforePgn}\n\n${pgn}`);
    // Only our exact append advances a known common base. Other edits, including edits made during
    // the request, remain visible to the next three-way conflict check.
    if (after.hash === expected.hash) {
      const rows = await this.deps.db.all<{ id: string; chapter_map: string }>('SELECT id,chapter_map FROM study_sync_records WHERE lichess_study_id=?', [studyId]);
      for (const row of rows) {
        const map = JSON.parse(row.chapter_map) as ChapterMap;
        if (!map.pending && map.remoteHash === before.hash) {
          map.remoteHash = after.hash;
          await this.deps.db.run('UPDATE study_sync_records SET chapter_map=? WHERE id=?', [JSON.stringify(map), row.id]);
        }
      }
    }
    return created[0]?.id ?? null;
  }
}
