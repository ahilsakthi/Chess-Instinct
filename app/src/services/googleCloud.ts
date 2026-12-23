import { encodeLight, decodeLight } from './lightRestore';
import type { Connectivity, Db, HttpResponse, IdSource, TimeSource } from '../shared/platform';
import { cryptoIds, systemTime } from '../shared/platform';
import type { CloudErrorEvent, CloudRow, CloudSnapshot, GoogleAuth, GoogleAuthorizedRequest, GoogleCloudStatus } from '../shared/types';
import { CataloguePendingError, AccountService, ActiveAccountGameError, LocalProgressChangedError, canonicalJson, compatibleCloudSnapshot,snapshotHash,yieldForCloudWork } from './accountService';
import { SCHEMA_VERSION } from '../data/migrate';
import { moveAccuracy } from '../integration/realTraining';
import { sha256Hex } from './backup';
import { previewGames, previewProperties, readPreview } from './drivePreview';

const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const ERROR_LIMIT = 500;
const GAME_HEADERS = ['date', 'time', 'game type', 'opponent', 'result', 'moves', 'accuracy', 'minutes', 'rating after'];
const ERROR_HEADERS = ['time', 'build number', 'screen', 'what failed', 'short message'];

interface Envelope { format: 'chess-instinct-cloud/1'; snapshot: CloudSnapshot; errors: CloudErrorEvent[]; gameRatings: Record<string, number | null>; }
interface SyncRow { folder_id: string | null; file_id: string | null; sheet_id: string | null; base_hash: string | null; etag: string | null; cloud_saved_at: string | null; retry_until: string | null; retry_mandatory: number; retry_attempts: number; restore_pending:number; }
interface OutboxRow { operation_key: string; revision: number; }
interface RemoteFile { id: string; version?: string; sha256Checksum?: string; appProperties?: Record<string,string>; }
interface DriveVersion { version: string; etag: string; checksum?: string; }
function strongTag(response: HttpResponse, version?:string): string {
  const tag = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'etag')?.[1]?.trim() ?? '';
  // This local cache marker must never go on the wire as an If-Match validator.
  if (version && (!tag || tag.startsWith('W/'))) return 'version:' + version;
  if (!/^"[!#-~]+"$/.test(tag)) throw new Error('Google did not confirm the cloud save version. No games were replaced.');
  return tag;
}
interface RemoteSave { id: string; etag: string; envelope: Envelope; needsSchemaUpgrade:boolean; hasQuick?:boolean; }
class SaveHistoryError extends Error {}
class CloudHttpError extends Error {
  constructor(readonly status: number,readonly rateLimited: boolean,readonly retryAt: number | null) { super(`Google could not finish the save (${status}). Your games are still on this phone.`); }
}
/** HTTP Retry-After can be an integer number of seconds or an HTTP-date. Never shorten a valid server delay. */
function retryAfter(response: HttpResponse,now: number): number | null {
  const value=Object.entries(response.headers).find(([key]) => key.toLowerCase()==='retry-after')?.[1]?.trim();
  if(!value) return null;
  const deadline=/^\d+$/.test(value) ? now+Number(value)*1000 : Date.parse(value);
  return Number.isFinite(deadline) && deadline>now && deadline<=8640000000000000 ? deadline : null;
}
function rateLimited(response: HttpResponse): boolean {
  if(response.status===429) return true;
  if(response.status!==403) return false;
  try {
    const error=JSON.parse(response.body) as { error?: { errors?: Array<{ reason?: string }> } };
    return error.error?.errors?.some((entry) => ['rateLimitExceeded','userRateLimitExceeded'].includes(entry.reason ?? '')) ?? false;
  } catch { return false; }
}

export function scrubCloudErrorText(message: string, max = 240): string {
  return message.replace(/Bearer\s+\S+|(?:ya29\.|lip_|liph_|1\/\/)[A-Za-z0-9_./-]+/gi, '[sign-in secret removed]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email removed]')
    .replace(/(?:\+?\d[\d ().-]{7,}\d)/g, '[number removed]').replace(/[\r\n]+/g, ' ').slice(0, max);
}
const cleanMessage = scrubCloudErrorText;
function errorsById(...groups: CloudErrorEvent[][]): CloudErrorEvent[] {
  const byId = new Map<string, CloudErrorEvent>();
  for (const group of groups) for (const error of group) {
    if (!error || typeof error.id !== 'string' || !Number.isFinite(Date.parse(error.time))) throw new Error('The cloud error log is damaged');
    byId.set(error.id, { id: error.id.slice(0, 160), time: error.time, build: cleanMessage(String(error.build), 40), screen: cleanMessage(String(error.screen), 80), action: cleanMessage(String(error.action), 120), message: cleanMessage(String(error.message)) });
  }
  return [...byId.values()].sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id)).slice(-ERROR_LIMIT);
}

export interface GoogleCloudServiceDeps {
  db: Db;
  accounts: AccountService;
  auth: GoogleAuth;
  connectivity: Connectivity;
  buildNumber: string;
  time?: TimeSource;
  ids?: IdSource;
}

export class GoogleCloudService {
  private readonly time: TimeSource;
  private readonly ids: IdSource;
  private state: GoogleCloudStatus = { phase: 'SIGNED_OUT', pending: 0, savedAt: null, sheetUrl: null };
  private listeners = new Set<(status: GoogleCloudStatus) => void>();
  private inFlight: Promise<GoogleCloudStatus> | null = null;
  private localRevision = 0;
  private retryUntil = 0;
  private resolving = false;
  private manualRequested = false;
  private autoShortCircuit = false;
  private historyWarning?: string;
  private unsubscribeOwner?: () => void;
  private conflictHashes: { phone: string; cloud: string } | null = null;
  private resolution: ({ choice: 'PHONE' | 'CLOUD' } & { phone: string; cloud: string }) | null = null;
  constructor(private readonly deps: GoogleCloudServiceDeps) { this.time = deps.time ?? systemTime; this.ids = deps.ids ?? cryptoIds;
    deps.accounts.loadRemoteCatalogue = async (playerId, ref) => {
      if (!/^[A-Za-z0-9_-]+$/.test(ref.id)) throw new Error('Invalid backup reference');
      const state = await this.readState(playerId);
      const deadline = state.retry_until ? Date.parse(state.retry_until) : 0;
      if (state.retry_mandatory && deadline > this.time.nowMs()) throw new CloudHttpError(429,true,deadline);
      const response = await this.request({ method:'GET', url: `${DRIVE}/${ref.id}?alt=media` }).catch(async error => {
        if (error instanceof CloudHttpError && (error.rateLimited || error.retryAt)) {
          const until = Math.max(error.retryAt ?? 0, this.time.nowMs() + 60_000);
          state.retry_until = new Date(until).toISOString();
          state.retry_mandatory = 1;
          await this.saveState(playerId, state);
          throw new CloudHttpError(error.status,true,until);
        }
        throw error;
      });
      if (await sha256Hex(new TextEncoder().encode(response.body)) !== ref.checksum)
        throw new Error('The complete backup changed.');
      const full = JSON.parse(response.body) as Envelope;
      if (full.format !== 'chess-instinct-cloud/1' || full.snapshot?.playerId !== playerId)
        throw new Error('The backup belongs to another player.');
      return full.snapshot;
    };
  }
  status(): GoogleCloudStatus {
    const status = structuredClone(this.state);
    if (this.historyWarning) status.message = this.historyWarning;
    return status;
  }
  private trackStatusOwner(playerId: string): void {
    this.unsubscribeOwner?.();
    this.unsubscribeOwner = this.deps.accounts.subscribe(account => {
      if (account?.playerId === playerId) return;
      this.unsubscribeOwner?.();
      this.unsubscribeOwner = undefined;
      this.historyWarning = undefined;
      this.conflictHashes = null;
      this.resolution = null;
      this.retryUntil = 0;
      this.set({ phase: account ? 'PENDING' : 'SIGNED_OUT', pending: 0, savedAt: null, sheetUrl: null, message: undefined, conflict: undefined });
    });
  }
  /** Root schedules at most one background retry; deadlines are also persisted per account across restarts. */
  nextRetryAt(): string | null { return this.retryUntil>this.time.nowMs() ? new Date(this.retryUntil).toISOString() : null; }
  subscribe(listener: (status: GoogleCloudStatus) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private set(patch: Partial<GoogleCloudStatus>): void {
    this.state = { ...this.state, ...patch };
    if (this.state.phase !== 'SYNCING') delete this.state.preview;
    if (this.historyWarning && (this.state.phase === 'PENDING' || this.state.phase === 'CHECKING')) this.state.phase = 'ERROR';
    for (const listener of this.listeners) { try { listener(this.status()); } catch { /* a view cannot interrupt a durable save */ } }
  }
  private async currentPlayer(): Promise<string> { const current = await this.deps.accounts.current(); if (!current) throw new Error('Sign in to save your games'); return current.playerId; }
  private async pending(playerId: string): Promise<number> { return Number((await this.deps.db.get<{ count: number }>('SELECT COUNT(*) count FROM cloud_outbox WHERE player_id=?', [playerId]))?.count ?? 0); }
  private async enqueue(tx: Db, playerId: string, key: string): Promise<void> {
    await tx.run(`INSERT INTO cloud_outbox(player_id,operation_key,revision,created_at) VALUES(?,?,1,?)
      ON CONFLICT(player_id,operation_key) DO UPDATE SET revision=cloud_outbox.revision+1`, [playerId, key, this.time.nowIso()]);
  }
  /** This lease is purely local. A foreground result must never wait for an account's remote HTTP lease. */
  private async localAccount<T>(work: (tx: Db, playerId: string) => Promise<T>): Promise<T> {
    const result = await this.deps.db.transaction(async (tx) => {
      const owner = await tx.get<{ player_id: string }>('SELECT player_id FROM cloud_session WHERE id=1 AND signed_in=1');
      if (!owner) throw new Error('Sign in to save your games');
      const value = await work(tx, owner.player_id);
      const pending = Number((await tx.get<{ count: number }>('SELECT COUNT(*) count FROM cloud_outbox WHERE player_id=?', [owner.player_id]))?.count ?? 0);
      return { playerId: owner.player_id, pending, value };
    });
    this.localRevision++;
    if ((await this.deps.accounts.current())?.playerId === result.playerId) {
      // A durable edit (including ACCOUNT_READY) is not a successful retry or a conflict choice.
      if (['SYNCING', 'CONFLICT', 'ERROR'].includes(this.state.phase)) this.set({ pending: result.pending });
      else this.set({ phase: 'PENDING', pending: result.pending, message: undefined });
    }
    return result.value;
  }
  async enqueueSave(reason: string): Promise<void> {
    // A lifecycle checkpoint must survive offline restarts without masking a queued edit.
    await this.localAccount(async (tx, playerId) => this.enqueue(tx, playerId, reason === 'APP_PAUSE' ? 'pause' : 'save'));
  }
  /** Commits an account-bound local edit and its save request together, without waiting for Google. */
  async saveLocalEdit<T>(expectedPlayerId: string, edit: (tx: Db) => Promise<T>): Promise<T> {
    return this.localAccount(async (tx, playerId) => {
      if (playerId !== expectedPlayerId) throw new Error('The signed-in account changed. Reopen your opening set and try again.');
      const result = await edit(tx);
      await this.enqueue(tx, playerId, 'save');
      return result;
    });
  }
  async enqueueGame(gameId: string): Promise<void> {
    await this.localAccount(async (tx, playerId) => {
      const game = await tx.get<CloudRow>("SELECT id FROM games WHERE id=? AND status='COMPLETED'", [gameId]);
      if (!game) throw new Error('Finish this game before saving it');
      const profile = await tx.get<CloudRow>('SELECT calibrated_rating,reported_lichess_rapid FROM player_profile WHERE id=1');
      await tx.run('INSERT OR IGNORE INTO cloud_game_log(player_id,game_id,rating_after,recorded_at) VALUES(?,?,?,?)', [playerId, gameId, profile?.calibrated_rating ?? profile?.reported_lichess_rapid ?? null, this.time.nowIso()]);
      await this.enqueue(tx, playerId, `game:${gameId}`);
    });
  }
  private async storeError(playerId: string, error: { id: string; screen: string; action: string; message: string; time?: string; build?: string }, db = this.deps.db): Promise<void> {
    await db.transaction(async (tx) => {
      const at = error.time && Number.isFinite(Date.parse(error.time)) ? new Date(error.time).toISOString() : this.time.nowIso();
      await tx.run(`INSERT INTO cloud_errors(player_id,id,time,build,screen,action,message) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(player_id,id) DO UPDATE SET time=excluded.time,build=excluded.build,screen=excluded.screen,
          action=excluded.action,message=excluded.message WHERE excluded.id LIKE 'sync:%'`,
        [playerId, error.id.slice(0, 160), at, cleanMessage(error.build ?? this.deps.buildNumber, 40), cleanMessage(error.screen, 80), cleanMessage(error.action, 120), cleanMessage(error.message)]);
      await tx.run('DELETE FROM cloud_errors WHERE player_id=? AND id NOT IN (SELECT id FROM cloud_errors WHERE player_id=? ORDER BY time DESC,id DESC LIMIT ?)', [playerId, playerId, ERROR_LIMIT]);
    });
  }
  async recordError(error: { id?: string; screen: string; action: string; message: string; time?: string; build?: string }, expectedPlayerId?: string): Promise<void> {
    await this.localAccount(async (tx, playerId) => {
      if (expectedPlayerId && playerId !== expectedPlayerId) throw new Error('The signed-in player changed before this error was saved.');
      await this.storeError(playerId, { ...error, id: error.id ?? this.ids.newId() }, tx);
      await this.enqueue(tx, playerId, 'errors');
    });
  }
  private async request(req: GoogleAuthorizedRequest): Promise<HttpResponse> {
    // Native code must apply the same host/path policy, because it owns the credential.
    const url = new URL(req.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !((url.host === 'www.googleapis.com' && /^\/(?:upload\/)?drive\/v3\/files(?:\/|$)/.test(url.pathname)) || (url.host === 'sheets.googleapis.com' && url.pathname.startsWith('/v4/spreadsheets/')))) throw new Error('This Google request is not allowed');
    const response = await this.deps.auth.request({ ...req, timeoutMs: req.timeoutMs ?? 30_000 });
    if (response.status === 304 && req.method === 'GET' && req.headers?.['If-None-Match']) return response;
    if (response.status < 200 || response.status >= 300) throw new CloudHttpError(response.status,rateLimited(response),retryAfter(response,this.time.nowMs()));
    return response;
  }
  private async files(query: string): Promise<RemoteFile[]> {
    const result: RemoteFile[] = []; let pageToken = '';
    do {
      const fields = query.includes('appProperties') ? 'id,version,appProperties,sha256Checksum' : 'id';
      const url = `${DRIVE}?q=${encodeURIComponent(`trashed = false and ${query}`)}&fields=files(${fields}),nextPageToken,incompleteSearch&pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const response = JSON.parse((await this.request({ method: 'GET', url })).body) as { files?: RemoteFile[]; nextPageToken?: string; incompleteSearch?:boolean };
      if (!Array.isArray(response.files) || response.incompleteSearch) throw new SaveHistoryError('Drive showed only part of the file list. Try syncing again later.');
      for (const file of response.files) { if (!file.id || !/^[A-Za-z0-9_-]+$/.test(file.id)) throw new Error('Google returned an invalid file ID'); result.push(file); }
      pageToken = response.nextPageToken ?? '';
    } while (pageToken);
    return result;
  }
  private async createMetadata(metadata: object): Promise<string> {
    const response = await this.request({ method: 'POST', url: `${DRIVE}?fields=id`, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metadata) });
    const id = (JSON.parse(response.body) as { id?: string }).id;
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Google did not confirm the created file');
    return id;
  }
  private async readState(playerId: string): Promise<SyncRow> { return await this.deps.db.get<SyncRow>('SELECT folder_id,file_id,sheet_id,base_hash,etag,cloud_saved_at,retry_until,retry_mandatory,retry_attempts,restore_pending FROM cloud_sync_state WHERE player_id=?', [playerId]) ?? { folder_id: null, file_id: null, sheet_id: null, base_hash: null, etag: null, cloud_saved_at: null, retry_until:null,retry_mandatory:0,retry_attempts:0,restore_pending:0 }; }
  private async saveState(playerId: string, state: SyncRow, db = this.deps.db): Promise<void> {
    await db.run(`INSERT INTO cloud_sync_state(player_id,folder_id,file_id,sheet_id,base_hash,etag,cloud_saved_at,retry_until,retry_mandatory,retry_attempts,restore_pending) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(player_id) DO UPDATE SET folder_id=excluded.folder_id,file_id=excluded.file_id,sheet_id=excluded.sheet_id,base_hash=excluded.base_hash,etag=excluded.etag,cloud_saved_at=excluded.cloud_saved_at,retry_until=excluded.retry_until,retry_mandatory=excluded.retry_mandatory,retry_attempts=excluded.retry_attempts,restore_pending=excluded.restore_pending`, [playerId, state.folder_id, state.file_id, state.sheet_id, state.base_hash, state.etag, state.cloud_saved_at,state.retry_until,state.retry_mandatory,state.retry_attempts,state.restore_pending]);
  }
  private async driveVersion(id: string): Promise<DriveVersion> {
    const response = await this.request({ method:'GET', url:`${DRIVE}/${id}?fields=id,version,sha256Checksum` });
    const file = JSON.parse(response.body) as { id?:string; version?:string; sha256Checksum?:string };
    if (file.id !== id || typeof file.version !== 'string' || !/^\d+$/.test(file.version)
      || (file.sha256Checksum !== undefined && (typeof file.sha256Checksum !== 'string' || !/^[0-9a-f]{64}$/i.test(file.sha256Checksum)))) {
      throw new Error('Google returned an invalid save version.');
    }
    return { version:file.version, etag:strongTag(response,file.version), checksum:file.sha256Checksum?.toLowerCase() };
  }
  private async savedTag(id:string, payload:string, response:HttpResponse): Promise<string> {
    if (!this.deps.auth.driveMetadataVersions) return response.headers.etag ?? response.headers.ETag ?? '';
    // A different phone could have saved since our write. Never associate an
    // unverified later revision with our local hash, even on first creation.
    const saved = await this.driveVersion(id);
    if (!saved.checksum) return '';
    if (saved.checksum !== await sha256Hex(new TextEncoder().encode(payload))) throw new Error('The cloud save changed. Check both copies.');
    return saved.etag;
  }
  private async latestFile(playerId:string, confirmedId:string | null): Promise<RemoteFile | undefined> {
    const files = await this.files(`mimeType = 'application/json' and appProperties has {key='playerId' and value='${playerId}'}`);
    // A stale or truncated listing can look like a valid older chain, even
    // an empty one. Never roll back or create a new root in that case.
    if (confirmedId && !files.some(file=>file.id===confirmedId)) {
      throw new SaveHistoryError('Drive is missing your last save. Check Drive Trash, restore any missing save, then sync again.');
    }
    if (!files.length) return undefined;
    // Follow a single unbroken chain, never timestamps. Siblings, missing
    // ancestors and edits to any superseded file all need human review.
    const successors = new Map<string,RemoteFile>();
    const byId = new Map(files.map(file=>[file.id,file]));
    const conflict = new SaveHistoryError('Drive shows conflicting saves. Keep both copies and get help before syncing again.');
    if (byId.size !== files.length) throw conflict;
    for (const file of files) {
      const parent = file.appProperties?.previousId ?? '';
      if (successors.has(parent)) throw conflict;
      if (parent && (!byId.get(parent)?.version || byId.get(parent)?.version !== file.appProperties?.previousVersion)) throw conflict;
      successors.set(parent,file);
    }
    let head = successors.get('');
    let seen = 0;
    while (head) {
      if (++seen > files.length) throw conflict;
      const next = successors.get(head.id);
      if (!next) break;
      head = next;
    }
    if (seen !== files.length) throw conflict;
    return head;
  }
  private async readRemote(playerId: string, confirmedId:string | null, clean?: SyncRow, initialPull = false, head?: RemoteFile): Promise<RemoteSave | null | 'unchanged'> {
    const file = head ?? await this.latestFile(playerId,confirmedId); if (!file) return null;
    if (initialPull) performance.mark('restore:listed');
    const tag = clean?.file_id === file.id ? clean.etag : null;
    // A fresh download can validate its bytes against the listed head. Existing
    // accounts still need current metadata for conditional reads and writes.
    const listed = initialPull && typeof file.version === 'string' && /^\d+$/.test(file.version)
      && typeof file.sha256Checksum === 'string' && /^[0-9a-f]{64}$/i.test(file.sha256Checksum)
      ? { version: file.version, etag: 'version:' + file.version, checksum: file.sha256Checksum.toLowerCase() }
      : null;
    const before = this.deps.auth.driveMetadataVersions ? listed ?? await this.driveVersion(file.id) : null;
    // A display-only preview must never be applied to SQLite or become a save.
    if (initialPull && listed && file.appProperties?.playerId === playerId) {
      const games = await readPreview(playerId, listed.checksum, file.appProperties);
      if (games.length) {
        performance.mark('restore:preview');
        this.set({ preview: { playerId, games } });
      }
    }
    if (before && before.etag === tag) return 'unchanged';
    const headers = !before && tag && /^"[!#-~]+"$/.test(tag) ? { 'If-None-Match': tag } : undefined;
    const response = await this.request({ method: 'GET', url: `${DRIVE}/${file.id}?alt=media`, headers });
    if (initialPull) performance.mark('restore:downloaded');
    if (headers && response.status === 304) return 'unchanged';
    if (before) {
      if (before.checksum) {
        if (before.checksum !== await sha256Hex(new TextEncoder().encode(response.body))) throw new Error('The downloaded save did not match its version.');
      } else {
        const after = await this.driveVersion(file.id);
        if (before.version !== after.version || before.etag !== after.etag) throw new Error('The cloud save changed during download.');
      }
    }
    const envelope = JSON.parse(response.body) as Envelope;
    if (envelope?.format !== 'chess-instinct-cloud/1' || envelope.snapshot?.playerId !== playerId || !Array.isArray(envelope.errors) || !envelope.gameRatings || typeof envelope.gameRatings !== 'object' || Array.isArray(envelope.gameRatings)) throw new Error('The cloud save is damaged or belongs to another account');
    if(!Number.isInteger(envelope.snapshot.schemaVersion) || envelope.snapshot.schemaVersion<1 || envelope.snapshot.schemaVersion>SCHEMA_VERSION) throw new Error('The cloud save is from an unsupported version');
    const needsSchemaUpgrade=envelope.snapshot.schemaVersion!==SCHEMA_VERSION;
    envelope.snapshot=compatibleCloudSnapshot(envelope.snapshot);
    if (initialPull && before?.checksum && !this.state.preview && Array.isArray(envelope.snapshot.tables?.games)) {
      const games = previewGames(envelope.snapshot.tables.games);
      if (games.length) this.set({ preview: { playerId, games } });
    }
    for (const rating of Object.values(envelope.gameRatings)) if (rating !== null && (!Number.isFinite(rating) || typeof rating !== 'number')) throw new Error('The cloud rating history is damaged');
    envelope.errors = errorsById(envelope.errors);
    const etag = before?.etag ?? strongTag(response);
    return { id: file.id, etag, envelope,needsSchemaUpgrade, hasQuick: !!file.appProperties?.quickId && (!this.manualRequested || !!await this.readLight(playerId, file)) };
  }
  private async readLight(playerId:string, file:RemoteFile) {
    const props = file.appProperties;
    const checksum = file.sha256Checksum?.toLowerCase();
    if (!this.deps.auth.driveMetadataVersions || props?.playerId !== playerId ||
        !checksum || props.quickSource !== checksum || !/^[a-f0-9]{64}$/.test(checksum) ||
        !/^[A-Za-z0-9_-]+$/.test(props.quickId ?? '') || !/^[a-f0-9]{64}$/.test(props.quickHash ?? '')) return;
    try {
      const response = await this.request({ method:'GET', url: `${DRIVE}/${props.quickId}?alt=media` });
      if (await sha256Hex(new TextEncoder().encode(response.body)) !== props.quickHash) return;
      return decodeLight(response.body, playerId, checksum);
    } catch (error) {
      if (error instanceof CloudHttpError && (error.rateLimited || error.retryAt)) throw error;
      performance.mark('restore:companion-fallback');
      return;
    }
  }

  private async uploadJson(metadata: object, payload: string): Promise<{id:string;response:HttpResponse}> {
    const boundary = 'chess_instinct_cloud_boundary';
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${payload}\r\n--${boundary}--`;
    const response = await this.request({ method: 'POST', url: `${UPLOAD}?uploadType=multipart&fields=id`, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    const id = (JSON.parse(response.body) as { id?: string }).id;
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Google did not confirm the saved games');
    return { id, response };
  }
  private async writeRemote(envelope: Envelope, state: SyncRow, remote: RemoteSave | null): Promise<{ id: string; etag: string }> {
    const payload = JSON.stringify(envelope);
    if (remote && /^"[!#-~]+"$/.test(remote.etag)) {
      const response = await this.request({ method: 'PATCH', url: `${UPLOAD}/${remote.id}?uploadType=media`, headers: { 'Content-Type': 'application/json', 'If-Match': remote.etag }, body: payload });
      return { id: remote.id, etag: await this.savedTag(remote.id,payload,response) };
    }
    const playerId=envelope.snapshot.playerId;
    const predecessor = remote ? {previousId:remote.id,previousVersion:remote.etag.slice('version:'.length)} : {};
    if (remote) {
      const head=await this.latestFile(playerId,state.file_id);
      if (!/^version:\d+$/.test(remote.etag) || head?.id!==remote.id || head.version!==predecessor.previousVersion) throw new Error('The cloud save changed before upload.');
    }
    // Include the index on new immutable versions, never rewrite an existing
    // backup just to add a preview or break the Drive revision chain.
    const preview = this.deps.auth.driveMetadataVersions && envelope.snapshot.tables.games?.length
      ? await previewProperties(playerId, await sha256Hex(new TextEncoder().encode(payload)), envelope.snapshot.tables.games)
      : {};
    // Publish the pointer only with the matching immutable full backup. The
    // companion lacks playerId so older clients never treat it as a save.
    const quick: Record<string,string> = {};
    if (this.deps.auth.driveMetadataVersions && envelope.snapshot.tables.puzzles?.length) {
      const checksum = await sha256Hex(new TextEncoder().encode(payload));
      const small = await encodeLight(envelope.snapshot, checksum);
      if (small) {
        try {
          const { id } = await this.uploadJson({ name: `${playerId}.home.json`, mimeType: 'application/json',
            parents: [state.folder_id], appProperties: { chessInstinctApp: '1' } }, small);
          quick.quickId = id;
          quick.quickHash = await sha256Hex(new TextEncoder().encode(small));
          quick.quickSource = checksum;
        } catch (error) {
          if (error instanceof CloudHttpError && (error.rateLimited || error.retryAt)) throw error;
          performance.mark('cloud:companion-unavailable');
        }
      }
    }
    const metadata = { name: `${playerId}.json`, mimeType: 'application/json', parents: [state.folder_id], appProperties: { playerId, chessInstinctApp: '1', ...predecessor, ...preview, ...quick } };
    const { id, response } = await this.uploadJson(metadata, payload);
    const etag=await this.savedTag(id,payload,response);
    if (this.deps.auth.driveMetadataVersions && (await this.latestFile(playerId,state.file_id))?.id!==id) throw new Error('Google has not confirmed the latest save.');
    return { id, etag };
  }
  private conflict(local: CloudSnapshot, remote: CloudSnapshot, phoneHash: string, cloudHash: string): void {
    this.conflictHashes = { phone: phoneHash, cloud: cloudHash };
    this.set({ phase: 'CONFLICT', message: 'Two phones have different games. Which copy should I keep?', conflict: { phone: { gameCount: local.games.length, savedAt: local.savedAt }, cloud: { gameCount: remote.games.length, savedAt: remote.savedAt } } });
  }
  async resolveConflict(choice: 'PHONE' | 'CLOUD'): Promise<GoogleCloudStatus> {
    if (this.resolving) throw new Error('A conflict choice is already being saved');
    if (!this.conflictHashes) throw new Error('Check the cloud save before choosing a copy');
    const hashes={ ...this.conflictHashes };this.resolving=true;
    try {
      // A listener can choose immediately as CONFLICT is emitted, before the current promise is cleared.
      // Wait for that pass, then start a real hash-bound manual pass instead of swallowing the choice.
      if(this.inFlight) await this.inFlight;
      this.resolution = { choice,...hashes };return await this.sync({ trigger:'MANUAL' });
    } finally { this.resolving=false; }
  }
  sync(options: { trigger?: 'AUTO' | 'MANUAL'; afterSignIn?: boolean } = {}): Promise<GoogleCloudStatus> {
    const trigger=options.trigger ?? 'MANUAL';
    if(this.inFlight) { if(trigger==='MANUAL') this.manualRequested=true;return this.inFlight; }
    const run=this.coalescedSync(trigger, options.afterSignIn === true).catch(error => {
      if (!(error instanceof CataloguePendingError)) throw error;
      // Avoid a tight retry loop on a full disk. Manual sync can retry immediately.
      this.retryUntil = error.cause instanceof CloudHttpError && error.cause.retryAt || this.time.nowMs() + 60_000;
      this.set({phase: 'ERROR', message: 'Puzzle restore paused. Your games are on this phone. We’ll retry.'});
      return this.status();
    });
    const tracked=run.finally(() => { if(this.inFlight===tracked) this.inFlight=null; });
    this.inFlight=tracked;return tracked;
  }
  private async coalescedSync(trigger: 'AUTO' | 'MANUAL', afterSignIn: boolean): Promise<GoogleCloudStatus> {
    this.manualRequested=trigger==='MANUAL';this.autoShortCircuit=false;
    const revision=this.localRevision;
    const first=await this.syncImpl(trigger, afterSignIn);
    if (afterSignIn && first.phase === 'PENDING') return first;
    if(this.autoShortCircuit && this.manualRequested) return this.syncImpl('MANUAL');
    // Exactly one follow-up absorbs new durable revisions. Continuing writes remain pending for the next
    // pause/reconnect/result/manual trigger; request storms cannot create an unbounded promise queue.
    if(this.localRevision!==revision && ['IDLE','PENDING'].includes(first.phase) && !this.nextRetryAt()) return this.syncImpl(this.manualRequested ? 'MANUAL':trigger);
    return first;
  }
  private async syncImpl(trigger: 'AUTO' | 'MANUAL', afterSignIn = false): Promise<GoogleCloudStatus> {
    if (!(await this.deps.accounts.current())) { this.retryUntil=0;this.set({ phase: 'SIGNED_OUT', pending: 0, savedAt: null, sheetUrl: null, conflict: undefined, message: undefined }); return this.status(); }
    return this.deps.accounts.withAccount(async (session) => {
      const playerId = session.account.playerId;
      this.trackStatusOwner(playerId);
      if (trigger === 'AUTO' && this.state.phase === 'CONFLICT') return this.status();
      const batch = await this.deps.db.all<OutboxRow>('SELECT operation_key,revision FROM cloud_outbox WHERE player_id=? ORDER BY created_at,operation_key', [playerId]);
      const state = await this.readState(playerId);
      this.retryUntil=state.retry_until ? Date.parse(state.retry_until) : 0;
      if(this.retryUntil>this.time.nowMs() && (state.retry_mandatory===1 || trigger==='AUTO' && !this.manualRequested)) {
        this.autoShortCircuit=state.retry_mandatory!==1;
        if (this.state.phase === 'ERROR') return this.status();
        this.set({ phase:'PENDING',pending:batch.length,savedAt:state.cloud_saved_at,sheetUrl:state.sheet_id ? `https://docs.google.com/spreadsheets/d/${state.sheet_id}/edit` : null,
          message:'Google is busy. Your games are saved on this phone; cloud saving will retry shortly.',conflict:undefined });return this.status();
      }
      const details = { pending: batch.length, savedAt: state.cloud_saved_at, sheetUrl: state.sheet_id ? `https://docs.google.com/spreadsheets/d/${state.sheet_id}/edit` : null, message: undefined, conflict: undefined };
      const checking = trigger === 'AUTO' && !this.manualRequested && batch.every(item => item.operation_key === 'pause')
        && !this.resolution && !this.conflictHashes && !state.restore_pending && !state.retry_until
        && !state.retry_attempts && !state.retry_mandatory && !!state.sheet_id && !!state.cloud_saved_at && !!state.etag;
      // Do not announce a save while only checking for changes.
      this.set({ ...details, phase: checking ? 'CHECKING' : 'SYNCING' });
      if (!(await this.deps.connectivity.isOnline())) { this.set({ phase: 'OFFLINE', message: 'Offline. Your games will save when the internet comes back.' }); return this.status(); }
      let local: CloudSnapshot | null = null; let remote: RemoteSave | null = null;
      try {
        // A newly separated player has only starter data. Avoid reading, sorting
        // and hashing the entire v16 catalog twice just to discard it on pull.
        const initial = !state.base_hash && !state.file_id && !state.restore_pending &&
          !batch.length && !this.resolution && !this.conflictHashes ? await session.initialPull?.(afterSignIn) : undefined;
        const head = initial && afterSignIn ? await this.latestFile(playerId, null) : undefined;
        if (initial && head) {
          performance.mark('restore:head');
          const light = await this.readLight(playerId, head);
          if (light) {
            performance.mark('restore:quick');
            await initial(light.snapshot, { id:head.id, checksum:head.sha256Checksum!.toLowerCase(), baseHash:light.baseHash });
            performance.mark('restore:applied');
            // Never put a partial snapshot in the upload or Sheets paths.
            state.file_id = head.id;
            state.base_hash = light.baseHash;
            state.cloud_saved_at = light.snapshot.savedAt;
            state.etag = null;
            await this.deps.db.transaction(async tx => {
              await this.saveState(playerId, state, tx);
              await this.enqueue(tx, playerId, 'save');
            });
            this.set({ phase:'PENDING', pending:await this.pending(playerId), savedAt:light.snapshot.savedAt });
            return this.status();
          }
        }
        const first = initial ? afterSignIn && !head ? null : await this.readRemote(playerId, null, undefined, true, head) : undefined;
        let localHash: string;
        if (initial && first && first !== 'unchanged') {
          const incoming = first.envelope.snapshot;
          localHash = await snapshotHash(incoming);
          performance.mark('restore:hashed');
          // Full validation and the writer-version check precede any replacement.
          await initial(incoming);
          performance.mark('restore:applied');
          local = incoming;
        } else {
          local = await session.capture();
          localHash = await snapshotHash(local);
        }
        // Even a pause-only outbox cannot prove local progress has not changed.
        const clean = checking && !this.manualRequested && localHash === state.base_hash;
        if (checking && !clean) this.set({ phase: 'SYNCING' });
        const result = first !== undefined ? first : await this.readRemote(playerId, state.file_id, clean ? state : undefined);
        this.historyWarning = undefined;
        if (result === 'unchanged') {
          this.autoShortCircuit = true;
          // The only eligible row is the pause checkpoint. A newer revision must stay queued.
          const checkpoint = batch[0];
          if (checkpoint) await this.deps.db.run("DELETE FROM cloud_outbox WHERE player_id=? AND operation_key='pause' AND revision=?", [playerId, checkpoint.revision]);
          const remaining = await this.pending(playerId);
          this.set({ phase: remaining ? 'PENDING' : 'IDLE', pending: remaining });
          return this.status();
        }
        if (clean) this.set({ phase: 'SYNCING' });
        remote = result;
        const remoteHash = remote ? (remote.envelope.snapshot === local ? localHash : await snapshotHash(remote.envelope.snapshot)) : null;
        let accepted = local; let acceptedHash = localHash;
        let shouldWrite = !remote || remote.needsSchemaUpgrade;
        if (remote && remoteHash !== localHash) {
          const remoteChanged = !state.base_hash || remoteHash !== state.base_hash;
          const localChanged = !state.base_hash || localHash !== state.base_hash;
          const resolution = this.resolution; this.resolution = null;
          const choice = resolution?.phone === localHash && resolution.cloud === remoteHash ? resolution.choice : undefined;
          const pull = choice ? choice === 'CLOUD' : state.restore_pending !== 1 &&
            ((!state.base_hash && !(await session.hasProgress())) || (remoteChanged && !localChanged));
          if (pull) {
            // Apply validates schema, keys and game history before the guarded local replacement.
            accepted = remote.envelope.snapshot; acceptedHash = remoteHash!; await session.apply(accepted, localHash);
          } else {
            // Validate changed data before offering a choice or overwriting the cloud copy.
            if (remoteChanged) await session.validate(remote.envelope.snapshot);
            if (!choice && (state.restore_pending === 1 || (remoteChanged && localChanged))) {
              this.conflict(local, remote.envelope.snapshot, localHash, remoteHash!); return this.status();
            }
            shouldWrite = true;
          }
        }
        const localErrors = await this.deps.db.all<CloudErrorEvent>('SELECT id,time,build,screen,action,message FROM cloud_errors WHERE player_id=?', [playerId]);
        const errors = errorsById(remote?.envelope.errors ?? [], localErrors);
        const ratings = Object.fromEntries((await this.deps.db.all<{ game_id: string; rating_after: number | null }>('SELECT game_id,rating_after FROM cloud_game_log WHERE player_id=?', [playerId])).map((row) => [row.game_id, row.rating_after]));
        const gameRatings = { ...(remote?.envelope.gameRatings ?? {}), ...ratings };
        const envelope: Envelope = { format: 'chess-instinct-cloud/1', snapshot: accepted, errors, gameRatings };
        // Sync failure diagnostics go straight to Sheets and join the next
        // changed backup. A lost POST response must not generate a clone.
        const backupErrors = (events:CloudErrorEvent[]) => remote?.etag.startsWith('version:') ? events.filter(e=>!e.id.startsWith('sync:')) : events;
        shouldWrite ||= canonicalJson(backupErrors(errors)) !== canonicalJson(backupErrors(remote?.envelope.errors ?? [])) || canonicalJson(gameRatings) !== canonicalJson(remote?.envelope.gameRatings ?? {});
        // For a completed first download, the account-ready background sync can
        // populate Sheets. Persist its job and the baseline together before showing
        // the home screen. A null etag prevents skipping repair after a restart.
        if (afterSignIn && remote && accepted === remote.envelope.snapshot && !shouldWrite &&
            !state.base_hash && !state.restore_pending && !batch.length) {
          state.file_id = remote.id;
          state.etag = null;
          state.base_hash = acceptedHash;
          state.cloud_saved_at = accepted.savedAt;
          await this.deps.db.transaction(async tx => {
            await this.saveState(playerId, state, tx);
            await this.enqueue(tx, playerId, 'save');
          });
          this.set({ phase: 'PENDING', pending: await this.pending(playerId), savedAt: accepted.savedAt });
          return this.status();
        }
        if (!state.folder_id) {
          const folders = await this.files(`mimeType = '${FOLDER_MIME}' and name = 'Chess Instinct'`);
          state.folder_id = folders.map((file) => file.id).sort()[0] ?? await this.createMetadata({ name: 'Chess Instinct', mimeType: FOLDER_MIME, appProperties: { chessInstinctApp: '1' } });
          await this.saveState(playerId, state);
        }
        // An explicit Save now upgrades an older backup without touching its predecessors.
        if (trigger === 'MANUAL' && !afterSignIn && remote?.etag.startsWith('version:') && !remote.hasQuick &&
            this.deps.auth.driveMetadataVersions && accepted.tables.puzzles?.some(row => row.setup_plies === 1)) shouldWrite = true;
        if (shouldWrite) { const saved = await this.writeRemote(envelope, state, remote); state.file_id = saved.id; state.etag = saved.etag; }
        else if (remote) { state.file_id = remote.id; state.etag = remote.etag; }
        state.base_hash = acceptedHash; state.cloud_saved_at = accepted.savedAt;
        // A crash or a failed log write must force the next check to repair Sheets.
        const completedEtag = state.etag;
        state.etag = null;
        await this.saveState(playerId, state); // Drive may be saved even if Sheets subsequently fails; outbox stays pending.
        if (!state.sheet_id) {
          const sheets = await this.files(`mimeType = '${SHEET_MIME}' and name = 'Chess Instinct Log'`);
          if (sheets.length > 1) throw new Error('There is more than one game log. Your games are saved, but the log needs checking.');
          state.sheet_id = sheets[0]?.id ?? await this.createMetadata({ name: 'Chess Instinct Log', mimeType: SHEET_MIME, parents: [state.folder_id], appProperties: { chessInstinctApp: '1' } });
          await this.saveState(playerId, state);
        }
        await this.writeSheet(state.sheet_id, envelope);
        await this.deps.db.transaction(async (tx) => {
          for (const item of batch) await tx.run('DELETE FROM cloud_outbox WHERE player_id=? AND operation_key=? AND revision=?', [playerId, item.operation_key, item.revision]);
          for (const [gameId, rating] of Object.entries(gameRatings)) await tx.run('INSERT OR IGNORE INTO cloud_game_log(player_id,game_id,rating_after,recorded_at) VALUES(?,?,?,?)', [playerId, gameId, rating, accepted.savedAt]);
        });
        this.conflictHashes = null;
        state.etag = completedEtag;
        state.retry_until=null;state.retry_mandatory=0;state.retry_attempts=0;state.restore_pending=0;this.retryUntil=0;
        await this.saveState(playerId,state);
        const remaining = await this.pending(playerId);
        this.set({ phase: remaining ? 'PENDING' : 'IDLE', pending: remaining, savedAt: state.cloud_saved_at, sheetUrl: `https://docs.google.com/spreadsheets/d/${state.sheet_id}/edit`, message: undefined, conflict: undefined });
      } catch (error) {
        if (error instanceof LocalProgressChangedError) {
          await this.localAccount(async (tx, ownerId) => this.enqueue(tx, ownerId, 'save'));
          this.set({ phase: 'PENDING', pending: await this.pending(playerId), message: error.message }); return this.status();
        }
        if (error instanceof ActiveAccountGameError) { this.set({ phase: 'PENDING', message: 'Your game is safe on this phone. It will save to Drive when it ends.' }); return this.status(); }
        if (error instanceof CloudHttpError && error.status === 412 && local && remote) {
          this.conflict(local, remote.envelope.snapshot, await snapshotHash(local), await snapshotHash(remote.envelope.snapshot));
          this.set({ message: 'Another phone just saved. Check both copies before choosing.' }); return this.status();
        }
        if (error instanceof SaveHistoryError) this.historyWarning = error.message;
        const first = batch[0];
        state.retry_attempts=Math.min(state.retry_attempts+1,31);
        // After three transient failures back off full snapshots to 1â€“15 minutes.
        // Retry-After still takes precedence, even for an explicit manual request.
        const seconds=state.retry_attempts<=3 ? 2**(state.retry_attempts-1) : Math.min(900,60*2**(state.retry_attempts-4));
        const backoff=1000*seconds+Math.floor(Math.random()*1000);
        this.retryUntil=Math.max(this.time.nowMs()+backoff,error instanceof CloudHttpError ? error.retryAt ?? 0 : 0);
        state.retry_until=new Date(this.retryUntil).toISOString();
        state.retry_mandatory=error instanceof CloudHttpError && (error.rateLimited || error.retryAt!==null) ? 1 : 0;
        await this.saveState(playerId,state);
        // JSON parser messages can include fragments of a private save.
        const message = error instanceof SyntaxError ? 'Google returned unreadable data.' : error instanceof Error ? error.message : 'The save could not finish';
        await this.storeError(playerId, { id: `sync:${first ? `${first.operation_key}:${first.revision}` : this.time.nowIso()}`, screen: 'Background', action: 'Save or sync', message });
        await this.deps.db.run('INSERT OR IGNORE INTO cloud_outbox(player_id,operation_key,revision,created_at) VALUES(?,?,1,?)', [playerId, 'errors', this.time.nowIso()]);
        this.set({ phase: error instanceof CloudHttpError && error.rateLimited ? 'PENDING':'ERROR', pending: await this.pending(playerId), message: error instanceof SaveHistoryError ? error.message : error instanceof CloudHttpError && error.rateLimited ? 'Google is busy. Your games are saved on this phone; cloud saving will retry shortly.':'Your games are still on this phone. The cloud save will try again.' });
      }
      return this.status();
    });
  }
  private async writeSheet(sheetId: string, envelope: Envelope): Promise<void> {
    const response = await this.request({ method: 'GET', url: `${SHEETS}/${sheetId}?fields=sheets(properties),spreadsheetUrl` });
    const meta = JSON.parse(response.body) as { sheets?: Array<{ properties: { sheetId: number; title: string; gridProperties?: { rowCount?: number; columnCount?: number } } }> };
    const tabs = new Map((meta.sheets ?? []).map((sheet) => [sheet.properties.title, sheet.properties]));
    const months = new Map<string, Array<string | number>[]>();
    const moves = envelope.snapshot.tables.game_moves ?? [];
    const movesByGame=new Map<string,CloudRow[]>();
    for(let i=0;i<moves.length;i++) {
      const move=moves[i]!,id=String(move.game_id),group=movesByGame.get(id) ?? [];group.push(move);movesByGame.set(id,group);
      if(i && i%2048===0) await yieldForCloudWork();
    }
    for (const game of [...envelope.snapshot.games].sort((a, b) => String(a.completed_at ?? a.started_at).localeCompare(String(b.completed_at ?? b.started_at)) || String(a.id).localeCompare(String(b.id)))) {
      if (game.status !== 'COMPLETED') continue;
      const date = new Date(String(game.completed_at ?? game.started_at));
      if (!Number.isFinite(date.getTime())) throw new Error('A saved game has an unreadable date');
      const stamp = date.toISOString(); // ISO/UTC keeps a month's canonical rows identical on both phones.
      const gameMoves = movesByGame.get(String(game.id)) ?? [];
      const scores = gameMoves.filter((move) => move.side === game.player_color && typeof move.win_prob_drop === 'number').map((move) => moveAccuracy(Number(move.win_prob_drop)));
      const accuracy: string | number = scores.length ? Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length * 10) / 10 : '';
      let spent = 0;
      let completeTiming = gameMoves.length > 0;
      for (const { time_spent_ms: elapsed } of gameMoves) {
        if (typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < 0) {
          completeTiming = false;
          break;
        }
        spent += elapsed;
      }
      // A partial clock record cannot establish total time on the recorded moves.
      const minutes = completeTiming && Number.isFinite(spent) ? Math.round(spent / 6000) / 10 : '';
      const row = [stamp.slice(0, 10), stamp.slice(11, 19), String(game.source ?? '').replace(/^IN_APP_/, '').toLowerCase().replace(/_/g, ' '), String(game.opponent_name ?? ''), String(game.result ?? ''), Math.ceil(gameMoves.length / 2), accuracy, minutes, envelope.gameRatings[String(game.id)] ?? ''];
      const month = stamp.slice(0, 7); const rows = months.get(month) ?? [GAME_HEADERS]; rows.push(row); months.set(month, rows);
    }
    // Clear months removed by an explicit conflict choice as well as writing the retained months.
    for (const title of tabs.keys()) if (/^\d{4}-\d{2}$/.test(title) && !months.has(title)) months.set(title, [GAME_HEADERS]);
    months.set('Errors', [ERROR_HEADERS, ...envelope.errors.map((error) => [error.time, error.build, error.screen, error.action, error.message])]);
    const requests: object[] = [];
    let nextId = Math.max(0, ...[...tabs.values()].map((tab) => tab.sheetId)) + 1;
    for (const [title, rows] of months) {
      let tab = tabs.get(title);
      const columnCount = title === 'Errors' ? 5 : 9;
      if (!tab) { tab = { title, sheetId: nextId++, gridProperties: { rowCount: Math.max(1000, rows.length), columnCount } }; requests.push({ addSheet: { properties: tab } }); }
      const rowCount = Math.max(tab.gridProperties?.rowCount ?? 1000, rows.length);
      if (rows.length > (tab.gridProperties?.rowCount ?? 1000) || (tab.gridProperties?.columnCount ?? 0) < columnCount) requests.push({ updateSheetProperties: { properties: { sheetId: tab.sheetId, gridProperties: { rowCount, columnCount: Math.max(tab.gridProperties?.columnCount ?? 0, columnCount) } }, fields: 'gridProperties' } });
      requests.push({ updateCells: { range: { sheetId: tab.sheetId, startRowIndex: 0, endRowIndex: rowCount, startColumnIndex: 0, endColumnIndex: columnCount }, rows: rows.map((row) => ({ values: row.map((value) => ({ userEnteredValue: typeof value === 'number' ? { numberValue: value } : { stringValue: value } })) })), fields: 'userEnteredValue' } });
    }
    await this.request({ method: 'POST', url: `${SHEETS}/${sheetId}:batchUpdate`, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requests }) });
  }
}
