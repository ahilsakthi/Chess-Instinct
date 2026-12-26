import { splitSnapshot } from './essentialSnapshot';
import { fillCatalogue } from './catalogueFill';
import type { Db, IdSource, SecretStore, TimeSource } from '../shared/platform';
import { cryptoIds, systemTime } from '../shared/platform';
import type { CloudRow, CloudSnapshot, GoogleAccount, GoogleAuth, GooglePlayer } from '../shared/types';
import { migrate, SCHEMA_VERSION } from '../data/migrate';
import { readSnapshotPayload, writeSnapshotPayload } from './snapshotPayload';
import { BackupError,BackupService, LICHESS_TOKEN_KEY, listTables, packBackup, sha256Hex, tableCounts, wipeAllTables, withRestoreInsertGuards,type RestoreResult } from './backup';

export const CLOUD_CONTROL_TABLES = ['cloud_accounts', 'cloud_session', 'cloud_snapshots', 'cloud_outbox', 'cloud_sync_state', 'cloud_errors', 'cloud_game_log'] as const;
const CONTROL = new Set<string>(CLOUD_CONTROL_TABLES);
const PACK_TABLES = ['puzzles', 'puzzle_themes', 'puzzle_openings'];
const SHIPPED = new Set(['content_items', 'middlegame_exercises', 'tablebase_verified', 'puzzles', 'puzzle_themes', 'puzzle_openings']);
const PROGRESS = ['games', 'rating_history', 'repertoire_nodes', 'puzzle_attempts', 'woodpecker_sets', 'middlegame_attempts', 'mistake_journal', 'srs_review_log', 'training_sessions'];
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const TECHNICAL_AUDIT_EVENTS = new Set(['BACKUP_GENERATED','BACKUP_EXPORTED', 'BACKUP_RESTORED', 'BACKUP_RESTORE_REJECTED', 'BACKUP_EXPORT_REJECTED', 'CONTENT_SEEDED', 'PUZZLE_PACK_IMPORTED']);

export class LegacyAccountChoiceError extends Error {
  readonly code = 'LEGACY_ACCOUNT_CHOICE';
  constructor(readonly playerId: string, readonly accountLabel: string, readonly activeGame: boolean) { super('This phone already has games. Keep them with this Google account?'); this.name = 'LegacyAccountChoiceError'; }
}
export class ActiveAccountGameError extends Error {
  readonly code = 'ACTIVE_GAME_IN_PROGRESS';
  constructor() { super('Finish your game before changing accounts or restoring games.'); }
}
export class LocalProgressChangedError extends Error {
  readonly code = 'LOCAL_PROGRESS_CHANGED';
  constructor() { super('A new result was saved on this phone. Check the cloud copy again before replacing it.'); }
}

export async function stablePlayerId(subject: string): Promise<string> {
  if (!subject || subject.length > 512) throw new Error('Google did not return a valid account ID');
  return `google-${await sha256Hex(new TextEncoder().encode(`google:${subject}`))}`;
}

/** These migrations add local controls and columns with defaults for older user rows. */
export function compatibleCloudSnapshot(snapshot:CloudSnapshot):CloudSnapshot {
  // Version 17 only widens allowed bot IDs. Existing rows need no conversion.
  if (Number.isInteger(snapshot?.schemaVersion) && snapshot.schemaVersion >= 11 && snapshot.schemaVersion <= 16) {
    return { ...snapshot, schemaVersion: 17 };
  }
  return snapshot;
}

/** Canonical serialization makes equal data compare equal even after SQL or JSON changes row/property order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** Prefer the browser task scheduler; MessageChannel avoids nested-timer clamping during large background jobs. */
export function yieldForCloudWork():Promise<void> {
  const scheduler=(globalThis as typeof globalThis & { scheduler?:{ yield?:()=>Promise<void> } }).scheduler;
  if(scheduler?.yield) return scheduler.yield();
  if(typeof MessageChannel!=='undefined') return new Promise<void>((resolve) => {
    const channel=new MessageChannel();
    channel.port1.onmessage=() => { channel.port1.close();channel.port2.close();resolve(); };
    channel.port2.postMessage(null);
  });
  return new Promise<void>((resolve) => setTimeout(resolve,0));
}

export async function snapshotHash(snapshot: CloudSnapshot): Promise<string> {
  const catalog = snapshot.tables.puzzles?.length ? await import('../data/compactPuzzleBank') : undefined;
  // Audit contains real learning progress too. Ignore only known transport/seed bookkeeping, never the whole table.
  const catalogIds = new Set<string>();
  for (const row of snapshot.tables.puzzles ?? []) {
    if (catalog?.isCompactCatalogRow(row)) catalogIds.add(String(row.puzzle_id));
  }
  const tables:string[]=[];let encoded=0;
  for(const [name,rows] of Object.entries(snapshot.tables).filter(([name]) => !['fen_eval_cache','explorer_cache'].includes(name)).sort(([a],[b]) => a.localeCompare(b))) {
    const canonicalRows:string[]=[];
    // SQL rows usually repeat a column layout. Reuse only the last layout per
    // table, including input order for keys that compare equal under localeCompare.
    let layout: string[] = [];
    let fields: {key: string; prefix: string}[] = [];
    for(const row of rows) {
      if(name==='audit_log' && TECHNICAL_AUDIT_EVENTS.has(String(row.event))) continue;
      if (name === 'puzzles' && catalogIds.has(String(row.puzzle_id))) continue;
      if (name === 'puzzle_themes' && typeof row.puzzle_id === 'string' && catalogIds.has(row.puzzle_id) && catalog?.isCompactCatalogTheme(row.puzzle_id, row.theme)) continue;
      let progress=row;
      if(name==='player_profile') { const { device_budgets:_device,updated_at:_updated,...rest }=row;progress=rest; }
      if (name === 'game_moves' && row.player_reflection === null) {
        // A missing note must keep the same sync baseline as it had before migration 013.
        const { player_reflection: _empty, ...move } = row;
        progress = move;
      }
      if (name === 'puzzles' && row.setup_plies === 1) {
        const { setup_plies: _defaultSetup, ...puzzle } = row;
        progress = puzzle;
      }
      if (name === 'study_evaluations' && row.evaluation_details === null) {
        const { evaluation_details: _empty, ...evaluation } = row;
        progress = evaluation;
      }
      if (name === 'analysis_nodes' && (row.marks_json === null || row.marks_json === '[]')) {
        // A newly added empty field must preserve the exact pre-016 progress hash.
        const { marks_json: _empty, ...node } = row;
        progress = node;
      }
      // Encode once, not on every O(n log n) comparison. Cooperative batches keep background hashing
      // from monopolising the WebView event loop, while preserving the existing canonical bytes exactly.
      if (!progress || typeof progress !== 'object' || Array.isArray(progress)) {
        canonicalRows.push(canonicalJson(progress));
      } else {
        const keys = Object.keys(progress);
        if (keys.length !== layout.length || keys.some((key, i) => key !== layout[i])) {
          layout = keys;
          fields = keys.slice().sort((a,b) => a.localeCompare(b))
            .map(key => ({key, prefix: JSON.stringify(key) + ':'}));
        }
        canonicalRows.push('{' + fields.map(({key, prefix}) => prefix + canonicalJson(progress[key])).join(',') + '}');
      }
      if(++encoded%256===0) await yieldForCloudWork();
    }
    await sortCanonicalRows(canonicalRows);
    tables.push(`${JSON.stringify(name)}:[${canonicalRows.join(',')}]`);
  }
  return sha256Hex(new TextEncoder().encode(`{"playerId":${JSON.stringify(snapshot.playerId)},"tables":{${tables.join(',')}}}`));
}

/** Stable merge passes preserve localeCompare ordering without one long native sort on a huge table. */
async function sortCanonicalRows(rows:string[]):Promise<void> {
  const run=256;
  for(let begin=0;begin<rows.length;begin+=run) {
    const sorted=rows.slice(begin,begin+run).sort((a,b) => a.localeCompare(b));
    for(let i=0;i<sorted.length;i++) rows[begin+i]=sorted[i]!;
    if(begin && begin%1024===0) await yieldForCloudWork();
  }
  if(rows.length<=run) return;
  let from=rows,to=new Array<string>(rows.length),comparisons=0;
  for(let width=run;width<rows.length;width*=2) {
    for(let begin=0;begin<rows.length;begin+=2*width) {
      const middle=Math.min(begin+width,rows.length),end=Math.min(begin+2*width,rows.length);let left=begin,right=middle;
      for(let at=begin;at<end;at++) {
        to[at]=left<middle && (right>=end || from[left]!.localeCompare(from[right]!)<=0) ? from[left++]! : from[right++]!;
        if(++comparisons%2048===0) await yieldForCloudWork();
      }
    }
    [from,to]=[to,from];
  }
  if(from!==rows) for(let i=0;i<rows.length;i++) rows[i]=from[i]!;
}

export interface AccountServiceDeps {
  db: Db;
  auth: GoogleAuth;
  secrets: SecretStore;
  /** Must support opening bytes too; native bootstrap supplies the bundled sql.js WASM locator. */
  createTempDb(bytes?: Uint8Array): Promise<Db>;
  time?: TimeSource;
  ids?: IdSource;
  /** Integrator closes Lichess streams and clears its separate auth before switching Google accounts. */
  beforeAccountChange?: () => Promise<void>;
  /** Attach the build's deterministic catalog before exposing any restored account data. */
  seedLocalCatalog?: (db: Db) => Promise<void>;
}

export class CataloguePendingError extends Error {}
export interface RemoteCatalogue { id: string; checksum: string; baseHash: string }
interface PendingDownload { format: 'catalogue-download/1'; essential: CloudSnapshot; ref: RemoteCatalogue }
export class AccountService {
  loadRemoteCatalogue?: (playerId: string, ref: RemoteCatalogue) => Promise<CloudSnapshot>;
  // A single-use witness for the empty profile created by the legacy separation
  // transaction. Any intervening write sends us back to ordinary conflict handling.
  private freshProfile?: { playerId: string; stamp: string };
  private async writeStamp(tx: Db): Promise<string | undefined> {
    // Read on the transaction's writer connection: total_changes covers that
    // connection; data_version covers commits from other connections.
    const stamp = await tx.get<{data_version:number;n:number}>('SELECT data_version,total_changes() AS n FROM pragma_data_version()');
    const version = stamp?.data_version, count = stamp?.n;
    return Number.isSafeInteger(version) && Number.isSafeInteger(count) ? `${version}:${count}` : undefined;
  }
  private readonly time: TimeSource;
  private readonly ids: IdSource;
  private readonly backup: BackupService;
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(account: GooglePlayer | null) => void>();
  constructor(private readonly deps: AccountServiceDeps) {
    this.time = deps.time ?? systemTime; this.ids = deps.ids ?? cryptoIds;
    this.backup = new BackupService({ db: deps.db, secretStore: deps.secrets, time: this.time, ids: this.ids, openBytes: deps.createTempDb });
  }
  // Account leases also cover exports, switching and manual restore. Resume a
  // crashed fill before any of those paths can capture a partial database.
  // A different native identity cannot download the previous player's private file.
  private async requireCompletedCatalogue(playerId: string): Promise<void> {
    if (await this.deps.db.get("SELECT 1 FROM cloud_outbox WHERE player_id=? AND operation_key='catalogue'", [playerId]))
      throw new CataloguePendingError('Sign back into your previous account to finish restoring your puzzles.');
  }
  private async finishCatalogue(): Promise<void> {
    const db = this.deps.db;
    const marker = "SELECT o.player_id FROM cloud_outbox o JOIN cloud_session s ON s.player_id=o.player_id WHERE s.id=1 AND o.operation_key='catalogue'";
    const pending = await db.get<{player_id:string}>(marker);
    if (!pending) return;
    const id = pending.player_id;
    const payload = await readSnapshotPayload(db, id);
    if (!payload) throw new Error('The complete puzzle backup is unavailable.');
    const saved = JSON.parse(payload) as CloudSnapshot | PendingDownload;
    const download = saved.format === 'catalogue-download/1' ? saved : undefined;
    let snapshot: CloudSnapshot;
    if (download) {
      const { ref, essential } = download;
      if (!this.loadRemoteCatalogue || essential.playerId !== id || (await this.current())?.playerId !== id ||
          !/^[A-Za-z0-9_-]+$/.test(ref.id) || !/^[a-f0-9]{64}$/i.test(ref.checksum))
        throw new LocalProgressChangedError();
      snapshot = await this.loadRemoteCatalogue(id, ref);
      if (snapshot.playerId !== id || await snapshotHash(snapshot) !== ref.baseHash)
        throw new LocalProgressChangedError();
      const token = await this.deps.secrets.get(LICHESS_TOKEN_KEY);
      if (token && JSON.stringify(snapshot).includes(token))
        throw new BackupError('TOKEN_IN_DATABASE', 'A sign-in secret was found in saved data. Nothing was restored.');
    } else snapshot = saved as CloudSnapshot;
    if (snapshot.playerId !== id) throw new LocalProgressChangedError();
    const guard = async (tx: Db): Promise<void> => {
      if ((await tx.get<{player_id:string}>(marker))?.player_id !== id) throw new LocalProgressChangedError();
    };
    const { catalogue, essential } = splitSnapshot(snapshot);
    if (download && canonicalJson(essential) !== canonicalJson(download.essential)) throw new LocalProgressChangedError();
    if (!catalogue.puzzles.length) throw new Error('Incomplete puzzle backup');
    await fillCatalogue(db, catalogue, guard);
    await db.transaction(async tx => {
      await guard(tx);
      if (download) await this.stash(snapshot, tx);
      await tx.run("DELETE FROM cloud_outbox WHERE player_id=? AND operation_key='catalogue'", [id]);
    });
  }
  private serial<T>(work: () => Promise<T>, resume = true): Promise<T> {
    const start = async () => {
      if (resume) {
        try { await this.finishCatalogue(); }
        catch (cause) { throw new CataloguePendingError('Puzzle restore is pending', { cause }); }
      }
      return work();
    };
    const run = this.queue.then(start, start);
    this.queue = run.catch(() => undefined);
    return run;
  }
  subscribe(listener: (account: GooglePlayer | null) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  // A view refresh must never make a committed switch look like an authentication failure.
  private notify(current: GooglePlayer | null): void { for (const listener of this.listeners) { try { listener(current); } catch { /* one view cannot break account state */ } } }
  private async owner(): Promise<(GooglePlayer & { signedIn: boolean }) | null> {
    const row = await this.deps.db.get<CloudRow>('SELECT a.*, s.signed_in FROM cloud_session s JOIN cloud_accounts a ON a.player_id = s.player_id WHERE s.id = 1');
    return row ? { playerId: String(row.player_id), subject: String(row.google_subject), name: String(row.name), ...(row.email ? { email: String(row.email) } : {}), ...(row.photo_url ? { photoUrl: String(row.photo_url) } : {}), signedIn: Number(row.signed_in) === 1 } : null;
  }
  async current(): Promise<GooglePlayer | null> { const owner = await this.owner(); if (!owner?.signedIn) return null; const { signedIn: _, ...account } = owner; return account; }
  /** Keep native identity stable for the whole HTTP/restore operation; switching/sign-out waits for this lease. */
  withAccount<T>(work: (session: { account: GooglePlayer; capture(): Promise<CloudSnapshot>; apply(snapshot: CloudSnapshot, expectedLocalHash?: string): Promise<void>; validate(snapshot: CloudSnapshot): Promise<void>; hasProgress(): Promise<boolean>; initialPull?(deferCatalogue?: boolean): Promise<((snapshot: CloudSnapshot, remote?: RemoteCatalogue) => Promise<void>) | undefined> }) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      const account = await this.current();
      if (!account) throw new Error('Sign in to save your games');
      return work({ account, capture: () => this.captureFor(account.playerId), apply: (snapshot, expectedLocalHash) => this.applyFor(snapshot, account.playerId, false, expectedLocalHash), validate: (snapshot) => this.applyFor(snapshot, account.playerId, true), hasProgress: () => this.hasProgress(),
        initialPull: async (deferCatalogue = false) => {
          const fresh = this.freshProfile;
          this.freshProfile = undefined;
          if (fresh?.playerId !== account.playerId ||
              await this.deps.db.transaction(tx => this.writeStamp(tx)) !== fresh.stamp) return;
          return (snapshot, remote) => this.applyFor(snapshot, account.playerId, false, undefined, undefined, fresh.stamp, deferCatalogue, remote);
        },
      });
    });
  }
  async hasProgress(db: Db = this.deps.db): Promise<boolean> {
    // New account-owned training/research tables must not become invisible when an additive migration lands.
    const known = new Set([...PROGRESS, ...CONTROL, ...SHIPPED, 'player_profile', 'audit_log', 'lichess_link', 'calibration_runs', 'kpi_targets', 'repertoires', 'fen_eval_cache', 'explorer_cache', 'template_events']);
    return this.progressRows(db, [...PROGRESS, ...(await listTables(db)).filter(table => !known.has(table))]);
  }
  private async progressRows(db: Db, tables: string[]): Promise<boolean> {
    // The first batch also checks the two tables where only specific rows count as progress.
    const allowed = [...TECHNICAL_AUDIT_EVENTS];
    const checks = [
      `SELECT 1 AS present FROM audit_log WHERE event IS NULL OR event COLLATE BINARY NOT IN (${allowed.map(() => '?').join(',')})`,
      'SELECT 1 AS present FROM player_profile WHERE id=1 AND (calibrated_rating IS NOT NULL OR calibrated_puzzle_rating IS NOT NULL)',
    ];
    // Batch existence probes across the native SQLite bridge, below SQLite's compound select limit.
    for (let i = 0; i < tables.length || i === 0; i += 100) {
      const probes = tables.slice(i, i + 100).map(table => `SELECT 1 AS present FROM ${ident(table)}`);
      const sql = (i === 0 ? [...checks, ...probes] : probes).join(' UNION ALL ');
      if (await db.get(sql + ' LIMIT 1', i === 0 ? allowed : [])) return true;
    }
    return false;
  }
  private async pristine(tx: Db): Promise<boolean> {
    // Any existing account, unsent work, catalog or unrecognised row takes the normal conflict path.
    if (await this.progressRows(tx, (await listTables(tx)).filter(t => t !== 'player_profile' && t !== 'audit_log'))) return false;
    const row = await tx.get(`SELECT 1 FROM player_profile WHERE display_name <> 'Player'
      OR reported_lichess_rapid IS NOT 1608 OR fide_id IS NOT NULL OR aicf_id IS NOT NULL
      OR calibration_status <> 'PENDING' OR baseline_started_at IS NOT NULL OR phase_ratings <> '{}'
      OR quote(settings) IS NOT (SELECT dflt_value FROM pragma_table_info('player_profile') WHERE name='settings')`);
    return !row;
  }
  private async hasActiveGame(): Promise<boolean> { return !!await this.deps.db.get("SELECT id FROM games WHERE status = 'ACTIVE'"); }
  private async noActiveGame(): Promise<void> { if (await this.hasActiveGame()) throw new ActiveAccountGameError(); }
  async signIn(options: { adoptLocalData?: boolean; expectedPlayerId?: string } = {}): Promise<GooglePlayer> {
    return this.serial(async () => {
      // A signed-out owner must be able to sign back into the same account to resume its saved live game.
      const previous = await this.owner();
      if (previous?.signedIn) { await this.noActiveGame(); await this.finishCatalogue(); }
      const identity = await this.deps.auth.signIn();
      performance.mark('restore:identity');
      try {
        if (previous && !previous.signedIn && previous.subject !== identity.subject) await this.requireCompletedCatalogue(previous.playerId);
        const account = await this.bind(identity, options); this.notify(account); return account;
      }
      catch (error) {
        // Never leave account A's local state usable with account B's newly selected native credential.
        await this.deps.auth.signOut().catch(() => undefined);
        await this.deps.db.run('UPDATE cloud_session SET signed_in = 0 WHERE id = 1');
        this.notify(null); throw error;
      }
    }, false);
  }
  async restore(): Promise<GooglePlayer | null> {
    return this.serial(async () => {
      const identity = await this.deps.auth.restore();
      if (!identity) { await this.deps.db.run('UPDATE cloud_session SET signed_in = 0 WHERE id = 1'); this.notify(null); return null; }
      const owner = await this.owner();
      if (!owner || owner.subject !== identity.subject) {
        // Cold-start recovery may finish a known switch, but never silently adopt pre-account data.
        try {
          if (owner) await this.requireCompletedCatalogue(owner.playerId);
          const account = await this.bind(identity, {}); this.notify(account); return account;
        } catch (error) {
          if (!(error instanceof LegacyAccountChoiceError || error instanceof ActiveAccountGameError || error instanceof CataloguePendingError)) throw error;
          // Native identity can persist before consent or before a live game blocks a switch.
          // Keep the game's owner and let them sign back in without retrying the blocked switch.
          await this.deps.db.run('UPDATE cloud_session SET signed_in = 0 WHERE id = 1');
          await this.deps.auth.signOut();
          this.notify(null);
          return null;
        }
      }
      await this.saveIdentity(identity, owner.playerId);
      await this.deps.db.run('UPDATE cloud_session SET signed_in = 1 WHERE id = 1');
      const account = { ...identity, playerId: owner.playerId };
      this.notify(account); return account;
    }, false);
  }
  async signOut(): Promise<void> {
    return this.serial(async () => {
      await this.noActiveGame();
      const owner = await this.owner();
      if (owner) await this.stash(await this.captureFor(owner.playerId));
      await this.deps.beforeAccountChange?.();
      await this.deps.auth.signOut();
      await this.deps.db.run('UPDATE cloud_session SET signed_in = 0 WHERE id = 1'); this.notify(null);
    });
  }
  private async saveIdentity(identity: GoogleAccount, playerId: string, db = this.deps.db): Promise<void> {
    await db.run(`INSERT INTO cloud_accounts(player_id, google_subject, name, email, photo_url, last_seen_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(player_id) DO UPDATE SET name=excluded.name, email=excluded.email, photo_url=excluded.photo_url, last_seen_at=excluded.last_seen_at`,
    [playerId, identity.subject, identity.name || 'Player', identity.email ?? null, identity.photoUrl ?? null, this.time.nowIso()]);
  }
  private async stash(snapshot: CloudSnapshot, db = this.deps.db): Promise<void> {
    await writeSnapshotPayload(db, snapshot.playerId, JSON.stringify(snapshot));
  }
  private async bind(identity: GoogleAccount, options: { adoptLocalData?: boolean; expectedPlayerId?: string }): Promise<GooglePlayer> {
    this.freshProfile = undefined;
    const playerId = await stablePlayerId(identity.subject);
    const owner = await this.owner();
    const legacyProgress = !owner && await this.hasProgress();
    // The native picker runs again after the prompt. Only the subject shown to the player can receive this choice.
    if (legacyProgress && (typeof options.adoptLocalData !== 'boolean' || options.expectedPlayerId !== playerId)) {
      throw new LegacyAccountChoiceError(playerId, identity.email || identity.name || 'Selected Google account', await this.hasActiveGame());
    }
    if (owner && owner.playerId !== playerId || !owner && !options.adoptLocalData) await this.noActiveGame();
    let switchingFence: { ownerId: string | null; snapshotPlayerId: string; hash: string; legacy?: CloudSnapshot } | undefined;
    if (owner && owner.playerId !== playerId) {
      // Quiesce the linked account first: intentional auth cleanup is not a competing player result,
      // and any result saved while cleanup waits must be included in the departing account snapshot.
      await this.deps.beforeAccountChange?.();
      const leaving = await this.captureFor(owner.playerId);
      switchingFence = { ownerId: owner.playerId,snapshotPlayerId: owner.playerId,hash: await snapshotHash(leaving) };
      await this.stash(leaving);
    }
    const separateLegacy = legacyProgress && options.adoptLocalData === false;
    if (separateLegacy && await this.startWithLocalArchive(identity, playerId)) return { ...identity, playerId };
    if (separateLegacy) {
      const legacy = await this.captureFor('legacy-unassigned');
      switchingFence = { ownerId: null, snapshotPlayerId: legacy.playerId, hash: await snapshotHash(legacy),
        legacy: { ...legacy, playerId: 'legacy-' + playerId } };
    }
    if (owner && owner.playerId !== playerId || separateLegacy) {
      await this.saveIdentity(identity, playerId);
      const cached = await readSnapshotPayload(this.deps.db, playerId);
      const state = cached === undefined ? await this.emptySnapshot(playerId, identity.name) : JSON.parse(cached) as CloudSnapshot;
      await this.applyFor(state, playerId, false, undefined, switchingFence);
    } else {
      const first = !owner && !legacyProgress && !await this.deps.secrets.get(LICHESS_TOKEN_KEY);
      const stamp = await this.deps.db.transaction(async (tx) => {
        // A pristine transaction already rechecks all progress tables and the session.
        const fresh = first && await this.pristine(tx);
        if (!fresh && !owner && await tx.get('SELECT 1 FROM cloud_session')) throw new LocalProgressChangedError();
        if (!fresh && !owner && !legacyProgress && await this.hasProgress(tx)) throw new LocalProgressChangedError();
        await this.saveIdentity(identity, playerId, tx);
        await tx.run('INSERT OR IGNORE INTO player_profile(id,display_name,reported_lichess_rapid) VALUES(1,?,1608)', [identity.name || 'Player']);
        await tx.run('INSERT INTO cloud_session(id,player_id,signed_in) VALUES(1,?,1) ON CONFLICT(id) DO UPDATE SET player_id=excluded.player_id,signed_in=1', [playerId]);
        return fresh ? this.writeStamp(tx) : undefined;
      });
      if (stamp) this.freshProfile = { playerId, stamp };
    }
    return { ...identity, playerId };
  }
  async capture(): Promise<CloudSnapshot> { return this.serial(async () => { const account = await this.current(); if (!account) throw new Error('Sign in to save your games'); return this.captureFor(account.playerId); }); }
  // Only for an explicit first-account separation. One transaction holds the write
  // lease from capture through binding. The old catalog never leaves SQLite.
  private async startWithLocalArchive(identity: GoogleAccount, playerId: string): Promise<boolean> {
    if (await this.deps.secrets.get(LICHESS_TOKEN_KEY)) return false;
    let stamp: string | undefined;
    const bound = await this.deps.db.transaction(async tx => {
      if (await tx.get('SELECT 1 FROM cloud_session')) throw new LocalProgressChangedError();
      if (await tx.get('SELECT 1 FROM cloud_accounts LIMIT 1')) return false;
      if (!await tx.get('SELECT 1 FROM puzzles LIMIT 1')) return false;
      const legacyId = 'legacy-' + playerId;
      const legacy = await this.captureFor(legacyId, tx, true);
      await this.saveIdentity(identity, playerId, tx);
      await tx.run('INSERT INTO cloud_accounts(player_id,google_subject,name,last_seen_at) VALUES(?,?,?,?)',
        [legacyId, 'local:' + legacyId, 'Games before Google sign-in', this.time.nowIso()]);
      await this.stash(legacy, tx);
      // Keep JSON-valued TEXT columns as strings and preserve all puzzle associations.
      const fields: string[] = [];
      for (const table of PACK_TABLES) {
        const columns = await tx.all<{ name: string; type: string }>(`PRAGMA table_info(${ident(table)})`);
        if (!columns.length || columns.some(c => !['TEXT', 'INTEGER'].includes(c.type))) throw new Error('Unsupported puzzle schema');
        const pairs = columns.map(c => `'${c.name.replace(/'/g, "''")}',${ident(c.name)}`).join(',');
        fields.push(`'$.tables.${table}',json((SELECT json_group_array(json_object(${pairs})) FROM ${ident(table)}))`);
      }
      await tx.run(`UPDATE cloud_snapshots SET payload=json_set(payload,${fields.join(',')}) WHERE player_id=?`, [legacyId]);
      const complete = PACK_TABLES.map(t => `json_array_length(payload,'$.tables.${t}')=(SELECT count(*) FROM ${ident(t)})`);
      if (!await tx.get(`SELECT 1 FROM cloud_snapshots WHERE player_id=? AND ${complete.join(' AND ')}`, [legacyId])) {
        throw new Error('Incomplete local archive');
      }
      await wipeAllTables(tx, Object.keys(legacy.tables).filter(t => !SHIPPED.has(t)));
      await tx.run('INSERT INTO player_profile(id,display_name,reported_lichess_rapid,device_budgets) VALUES(1,?,?,?)',
        [identity.name || 'Player', 1608, legacy.tables.player_profile?.[0]?.device_budgets ?? '{}']);
      await this.deps.seedLocalCatalog?.(tx);
      await tx.run('INSERT INTO cloud_session(id,player_id,signed_in) VALUES(1,?,1)', [playerId]);
      if ((await tx.all('PRAGMA foreign_key_check')).length) throw new Error('Invalid links after account change');
      stamp = await this.writeStamp(tx);
      return true;
    });
    if (bound && stamp) this.freshProfile = { playerId, stamp };
    return bound;
  }
  private async captureFor(playerId: string, db = this.deps.db, archivePackInSql = false): Promise<CloudSnapshot> {
    const token = await this.deps.secrets.get(LICHESS_TOKEN_KEY);
    let tables:Record<string,CloudRow[]>;
    if(db===this.deps.db) {
      // Keep the live connection lease short: copy a consistent file, then read/encode the entire
      // isolated snapshot cooperatively. Foreground results need not wait for all puzzle/history rows.
      const bytes=await db.exclusive(async (locked) => {
        if(await locked.get("SELECT id FROM games WHERE status='ACTIVE'")) throw new ActiveAccountGameError();
        return locked.exportBytes();
      });
      const isolated=await this.deps.createTempDb(bytes);
      try { tables=await this.captureTables(isolated,true); }
      finally { await isolated.close(); }
    } else {
      // The stale-progress fence supplies the destination transaction. Reading it directly is essential:
      // exporting a separate file here would lose the atomic compare-and-replace guarantee.
      tables=await db.transaction((tx) => this.captureTables(tx,false,archivePackInSql));
    }
    if(token) {
      let checked=0;
      for(const rows of Object.values(tables)) for(const row of rows) {
        if(JSON.stringify(row).includes(token)) throw new Error('A sign-in secret was found in saved data. Nothing was uploaded.');
        if(++checked%256===0) await yieldForCloudWork();
      }
    }
    const profile = tables.player_profile?.[0];
    return { format: 'chess-instinct-state/1', playerId, schemaVersion: SCHEMA_VERSION, savedAt: this.time.nowIso(), games: tables.games ?? [], rating: typeof profile?.calibrated_rating === 'number' ? profile.calibrated_rating : typeof profile?.reported_lichess_rapid === 'number' ? profile.reported_lichess_rapid : null, tables };
  }
  private async captureTables(db:Db,cooperative:boolean,archivePackInSql=false):Promise<Record<string,CloudRow[]>> {
    if(await db.get("SELECT id FROM games WHERE status='ACTIVE'")) throw new ActiveAccountGameError();
    const tables:Record<string,CloudRow[]>={};
    for(const table of await listTables(db)) if(!CONTROL.has(table)) {
      if (archivePackInSql && PACK_TABLES.includes(table)) continue;
      const schema=await db.get<{ sql:string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name=?",[table]);
      const keys=/\bWITHOUT\s+ROWID\b/i.test(schema?.sql ?? '')
        ? (await db.all<{ name:string;pk:number }>(`PRAGMA table_info(${ident(table)})`)).filter((column) => column.pk>0).sort((a,b) => a.pk-b.pk).map((column) => column.name) : ['rowid'];
      const columns=keys.map(ident).join(','),hasRowId=keys.length===1 && keys[0]==='rowid';let last:unknown[]|null=null;
      const rows:CloudRow[]=[];
      for(;;) {
        const page:CloudRow[]=await db.all(`SELECT *${hasRowId ? ',rowid AS __snapshot_rowid':''} FROM ${ident(table)} ${last ? `WHERE (${columns})>(${keys.map(() => '?').join(',')})`:''} ORDER BY ${columns} LIMIT 256`,last ?? []);
        if(!page.length) break;
        const tail=page[page.length-1]!;last=keys.map((key) => key==='rowid' ? tail.__snapshot_rowid : tail[key]);
        if(hasRowId) for(const row of page) delete row.__snapshot_rowid;
        rows.push(...page);if(page.length<256) break;if(cooperative) await yieldForCloudWork();
      }
      tables[table]=rows;
    }
    return tables;
  }
  private async emptySnapshot(playerId: string, name: string): Promise<CloudSnapshot> {
    const current = await this.captureFor(playerId);
    for (const table of Object.keys(current.tables)) if (!SHIPPED.has(table)) current.tables[table] = [];
    current.tables.player_profile = [{ id: 1, display_name: name || 'Player', reported_lichess_rapid: 1608 }];
    current.games = []; current.rating = 1608;
    return current;
  }
  async apply(snapshot: CloudSnapshot): Promise<void> {
    return this.serial(async () => { const player = await this.current(); if (!player) throw new Error('Sign in to restore your games'); await this.applyFor(snapshot, player.playerId); this.notify(player); });
  }
  /** Manual file restore keeps native identity/control state and records an explicit local restore intent. */
  async restoreManualBackup(bytes: Uint8Array,options: { adoptLegacyData?: boolean } = {}): Promise<RestoreResult> {
    return this.serial(async () => {
      const account=await this.current(),identity=await this.deps.auth.restore();
      if(!account || !identity || account.subject!==identity.subject || account.playerId!==await stablePlayerId(identity.subject)) throw new BackupError('NATIVE_ACCOUNT_MISMATCH','Sign in with the selected Google account before restoring this backup.');
      await this.noActiveGame();
      const result=await this.backup.restoreBackup(bytes,undefined,{
        manualAccount:{ playerId:account.playerId,adoptLegacyData:options.adoptLegacyData },
        beforeApply:async () => {
          const matches=async () => (await this.deps.auth.restore())?.subject===account.subject;
          if(!await matches()) throw new BackupError('NATIVE_ACCOUNT_MISMATCH','The selected Google account changed before this backup could be restored.');
          await this.deps.beforeAccountChange?.();
          if(!await matches()) throw new BackupError('NATIVE_ACCOUNT_MISMATCH','The selected Google account changed before this backup could be restored.');
        },
      });
      // The replacement and account binding are committed. Metadata and listener refresh cannot change that outcome.
      const refreshFailed = async (step: string) => {
        await this.deps.db.run("INSERT INTO audit_log(id,event,detail,created_at) VALUES(?,'BACKUP_RESTORE_REFRESH_FAILED',?,?)",
          [this.ids.newId(), JSON.stringify({ step }), this.time.nowIso()]).catch(() => undefined);
      };
      await this.saveIdentity(identity,account.playerId).catch(() => refreshFailed('account-metadata'));
      await this.current().then(player => this.notify(player)).catch(() => refreshFailed('account-view'));
      return result;
    });
  }
  async hasLegacyGames(): Promise<boolean> {
    const account = await this.current();
    return !!account && !!await this.deps.db.get('SELECT 1 FROM cloud_snapshots WHERE player_id=?',['legacy-' + account.playerId]);
  }

  /** Prepare an owner-bound backup for the normal confirmation, validation and restore flow. */
  async legacyBackup(): Promise<Uint8Array> {
    return this.withAccount(async ({account}) => {
      if ((await this.deps.auth.restore())?.subject !== account.subject || account.playerId !== await stablePlayerId(account.subject))
        throw new BackupError('NATIVE_ACCOUNT_MISMATCH','Sign in again to restore your older games.');
      const legacyId = 'legacy-' + account.playerId;
      const payload = await readSnapshotPayload(this.deps.db, legacyId);
      if (payload === undefined) throw new Error('No older games were found for this account.');
      const { manifest, bytes } = await this.prepareSnapshot(JSON.parse(payload) as CloudSnapshot,legacyId,false,account);
      return packBackup(manifest, bytes);
    });
  }

  private async prepareSnapshot(snapshot: CloudSnapshot, playerId: string, validateOnly: boolean, legacyOwner?: GooglePlayer): Promise<{manifest: import('./backup').BackupManifest; bytes: Uint8Array}> {
    await this.noActiveGame();
    snapshot=compatibleCloudSnapshot(snapshot);
    if (snapshot?.format !== 'chess-instinct-state/1' || snapshot.playerId !== playerId) throw new Error('The cloud save belongs to a different account');
    if (snapshot.schemaVersion !== SCHEMA_VERSION || !snapshot.tables || !Number.isFinite(Date.parse(snapshot.savedAt))) throw new Error('The cloud save is from an unsupported version or is damaged');
    if (canonicalJson(snapshot.games) !== canonicalJson(snapshot.tables.games)) throw new Error('The cloud game list does not match its saved data');
    // The saved copy retains the original device settings, even when the live
    // profile keeps this device's settings. Check before any transformation.
    const token = await this.deps.secrets.get(LICHESS_TOKEN_KEY);
    if (token && JSON.stringify(snapshot).includes(token)) {
      throw new BackupError('TOKEN_IN_DATABASE', 'A sign-in secret was found in saved data. Nothing was restored.');
    }
    const temp = await this.deps.createTempDb();
    try {
      await migrate(temp);
      const tables = (await listTables(temp)).filter((name) => !CONTROL.has(name));
      if (canonicalJson(Object.keys(snapshot.tables).sort()) !== canonicalJson([...tables].sort())) throw new Error('The cloud save has unexpected or missing tables');
      // Insert in FK creation order, restoring locked-set membership before locking and adding cycles.
      await temp.transaction(async (temp) => withRestoreInsertGuards(temp, async () => {
        const locks: Array<{ id: unknown; lockedAt: unknown }> = [];
        for (const table of tables) {
        const rows = snapshot.tables[table];
        if (!Array.isArray(rows)) throw new Error('The cloud save contains an invalid table');
        // An empty membership table still has to finish any deferred set locks.
        if (!rows.length && table !== 'woodpecker_set_puzzles') continue;
        const columns = new Set((await temp.all<{ name: string }>(`PRAGMA table_info(${ident(table)})`)).map((r) => r.name));
        // Batch only adjacent rows with the same insert columns. Old schemas
        // may omit optional columns and must still receive SQLite defaults.
        let shape = '', placeholders = '';
        let params: unknown[] = [];
        const flush = async () => {
          if (!params.length) return;
          await temp.run(`INSERT INTO ${ident(table)} (${shape}) VALUES ${placeholders}`, params);
          params = [];
          placeholders = '';
        };
        for (const row of rows) {
          if (!row || Array.isArray(row) || typeof row !== 'object' || Object.keys(row).some((key) => !columns.has(key))) throw new Error('The cloud save contains an invalid row');
          const values = { ...row };
          if (table === 'woodpecker_sets' && values.locked_at != null) { locks.push({ id: values.id, lockedAt: values.locked_at }); values.locked_at = null; }
          const keys = Object.keys(values);
          if (!keys.length) throw new Error('The cloud save contains an empty row');
          const next = keys.map(ident).join(',');
          if (shape !== next || params.length + keys.length > 900) await flush();
          shape = next;
          placeholders += (params.length ? ',' : '') + '(' + keys.map(() => '?').join(',') + ')';
          for (const key of keys) params.push(values[key]);
        }
        await flush();
        if (table === 'woodpecker_set_puzzles') { for (const lock of locks) await temp.run('UPDATE woodpecker_sets SET locked_at = ? WHERE id = ?', [lock.lockedAt, lock.id]); locks.length = 0; }
        }
      }, new Set(tables.filter(table => snapshot.tables[table]?.length))));
      if ((await temp.all('PRAGMA foreign_key_check')).length) throw new Error('The cloud save has broken links between games and progress');
      const profile = await temp.get<CloudRow>('SELECT * FROM player_profile WHERE id = 1');
      const rating = typeof profile?.calibrated_rating === 'number' ? profile.calibrated_rating : typeof profile?.reported_lichess_rapid === 'number' ? profile.reported_lichess_rapid : null;
      if (rating !== snapshot.rating) throw new Error('The cloud rating does not match its saved data');
      if (!validateOnly) {
        const localDevice = await this.deps.db.get<{ device_budgets: string }>('SELECT device_budgets FROM player_profile WHERE id=1');
        await temp.run('UPDATE player_profile SET device_budgets=? WHERE id=1', [localDevice?.device_budgets ?? '{}']);
        await this.deps.seedLocalCatalog?.(temp);
      }
      if (legacyOwner) {
        await temp.run('INSERT INTO cloud_accounts(player_id,google_subject,name,last_seen_at) VALUES(?,?,?,?)',
          [legacyOwner.playerId,legacyOwner.subject,legacyOwner.name,this.time.nowIso()]);
        await temp.run('INSERT INTO cloud_session(id,player_id,signed_in) VALUES(1,?,1)',[legacyOwner.playerId]);
      }
      const bytes = await temp.exportBytes();
      const manifest = { schemaVersion: SCHEMA_VERSION, createdAt: snapshot.savedAt, tableCounts: await tableCounts(temp), sha256: await sha256Hex(bytes) };
      return { manifest, bytes };
    } finally { await temp.close(); }
  }

  private async applyFor(snapshot: CloudSnapshot, playerId: string, validateOnly = false, expectedLocalHash?: string, switchingFence?: { ownerId: string | null; snapshotPlayerId: string; hash: string; legacy?: CloudSnapshot }, freshStamp?: string, deferCatalogue = false, remote?: RemoteCatalogue): Promise<void> {
    // Dispose of the staging database before the live transaction. A failed close
    // cannot turn an already committed replacement into a reported failure.
    const split = freshStamp && deferCatalogue ? splitSnapshot(compatibleCloudSnapshot(snapshot)) : undefined;
    if (remote && (!freshStamp || !deferCatalogue || split?.catalogue.puzzles.length)) throw new LocalProgressChangedError();
    const pending = !!remote || !!split?.catalogue.puzzles.length;
    if (pending) {
      const token = await this.deps.secrets.get(LICHESS_TOKEN_KEY);
      if (token && JSON.stringify(snapshot).includes(token))
        throw new BackupError('TOKEN_IN_DATABASE', 'A sign-in secret was found in saved data. Nothing was restored.');
    }
    const stage = await this.prepareSnapshot(split?.essential ?? snapshot, playerId, validateOnly);
    if (freshStamp) performance.mark('restore:staged');
    // The verifier accepts raw SQLite with a manifest. Avoid a second full-size
    // buffer on fresh installs, keeping the same checksum and target guards.
    const file = freshStamp ? stage.bytes : packBackup(stage.manifest, stage.bytes);
    if (validateOnly) {
      // Reuse the full legal-move, active-game, checksum and FK verifier against a disposable target.
      const target = await this.deps.createTempDb();
      try {
        await migrate(target);
        await new BackupService({ db: target, secretStore: this.deps.secrets, time: this.time, ids: this.ids, openBytes: this.deps.createTempDb }).restoreBackup(file);
      } finally { await target.close(); }
      return;
    }
    await this.backup.restoreBackup(file, freshStamp ? stage.manifest : undefined, {
      preserveCloudTables: true, bindPlayerId: playerId,
      saveSnapshot: async (tx) => {
        if (freshStamp) performance.mark('restore:copied');
        if (switchingFence?.legacy) {
          const legacy = switchingFence.legacy;
          await tx.run('INSERT INTO cloud_accounts(player_id,google_subject,name,last_seen_at) VALUES(?,?,?,?)',
            [legacy.playerId,'local:' + legacy.playerId,'Games before Google sign-in',this.time.nowIso()]);
          await this.stash(legacy,tx);
        }
        if (remote) {
          const download: PendingDownload = { format: 'catalogue-download/1', essential: snapshot, ref: remote };
          await writeSnapshotPayload(tx, playerId, JSON.stringify(download));
        } else await this.stash(compatibleCloudSnapshot(snapshot),tx);
        if (pending) await tx.run("INSERT INTO cloud_outbox(player_id,operation_key,revision,created_at) VALUES(?,'catalogue',1,?)", [playerId, this.time.nowIso()]);
      },
      ...(expectedLocalHash || switchingFence || freshStamp ? { assertTargetUnchanged: async (tx: Db) => {
        const owner = await tx.get<{ player_id: string; signed_in: number }>('SELECT player_id,signed_in FROM cloud_session WHERE id=1');
        if (freshStamp) {
          if (owner?.player_id !== playerId || owner.signed_in !== 1 || await this.writeStamp(tx) !== freshStamp)
            throw new LocalProgressChangedError();
        } else if (switchingFence) {
          if ((owner?.player_id ?? null) !== switchingFence.ownerId || await snapshotHash(await this.captureFor(switchingFence.snapshotPlayerId,tx)) !== switchingFence.hash) throw new LocalProgressChangedError();
        } else if (owner?.player_id !== playerId || owner.signed_in !== 1 || await snapshotHash(await this.captureFor(playerId, tx)) !== expectedLocalHash) throw new LocalProgressChangedError();
      } } : {}),
    });
  }
}
