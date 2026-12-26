// Backup / restore / delete-all (FR-DATA-01, FR-DATA-03, Invariant 4, NFR-PRIVACY).
// The Lichess token lives only in SecretStore; exportBackup refuses to produce a file that contains it.
import { Chess, isNormal, parseUci } from 'chessops';
import { normalizeMove } from 'chessops/chess';
import { makeFen, parseFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import { SCHEMA_VERSION, migrate } from '../data/migrate';
import { AuditLogRepo } from '../data/repositories/auditLogRepo';
import type { Db, IdSource, SecretStore, TimeSource } from '../shared/platform';
import { BOT_PRESETS } from '../domain/practice';
import { analysisMatchesSource, readStudyEvaluationDetails } from '../domain/analysisLab';
import { readStudyMarks } from '../domain/studyMarks';
import { readSnapshotPayload, writeSnapshotPayload } from './snapshotPayload';

/** SecretStore key of the Lichess OAuth token (Android Keystore-backed in production). */
export const LICHESS_TOKEN_KEY = 'lichess_token';

export interface BackupManifest {
  schemaVersion: number;
  createdAt: string;
  tableCounts: Record<string, number>;
  /** Lower-case hex SHA-256 of `bytes`. */
  sha256: string;
}
/**
 * `bytes` is the file to save/share: a self-describing container (magic + manifest JSON + SQLite bytes), so the
 * checksum travels with the file and is verified on every restore. `dbBytes` is the bare SQLite file inside it.
 */
export interface BackupFile { bytes: Uint8Array; dbBytes: Uint8Array; manifest: BackupManifest; }

export type BackupErrorCode =
  | 'TOKEN_IN_DATABASE' | 'SCHEMA_VERSION_MISMATCH' | 'BACKUP_INVALID' | 'BACKUP_CHECKSUM_MISMATCH' | 'BACKUP_CHECKSUM_MISSING'
  | 'ACTIVE_GAME_IN_PROGRESS' | 'ACTIVE_GAME_IN_BACKUP' | 'BACKUP_INCONSISTENT'
  | 'BACKUP_ACCOUNT_MISMATCH' | 'LEGACY_BACKUP_CHOICE' | 'NATIVE_ACCOUNT_MISMATCH' | 'ACCOUNT_RESTORE_REQUIRED';
export class BackupError extends Error {
  constructor(readonly code: BackupErrorCode, message: string) { super(message); this.name = 'BackupError'; }
}

export interface BackupServiceDeps {
  db: Db;
  secretStore: SecretStore;
  time: TimeSource;
  ids: IdSource;
  /**
   * Opens a backup file's bytes as a separate, temporary Db (tests: openSqlJsDb(bytes)).
   * Production needs a device implementation (see hand-off notes).
   */
  openBytes: (bytes: Uint8Array) => Promise<Db>;
}

/** `restoredActiveGameId` is always null: a backup holding an ACTIVE game is rejected (kept for API compatibility). */
export interface RestoreResult { schemaVersion: number; tableCounts: Record<string, number>; restoredActiveGameId: string | null; }
export interface RestoreOptions {
  preserveCloudTables?: boolean;
  bindPlayerId?: string;
  /** Commit the corresponding account snapshot with the restored game rows. */
  saveSnapshot?: (tx: Db) => Promise<void>;
  assertTargetUnchanged?: (tx: Db) => Promise<void>;
  manualAccount?: { playerId: string; adoptLegacyData?: boolean };
  /** Credential cleanup runs only after all source/account checks, outside the DB write transaction. */
  beforeApply?: () => Promise<void>;
}

export interface DeleteAllOptions {
  /**
   * The player confirmed that an ACTIVE game is resigned (recorded as a loss) before everything is erased.
   * Without it, deleteAllData refuses while a game is ACTIVE: delete-all must not be an escape from a live game.
   */
  resignActiveGame?: boolean;
}

// ------------------------------------------------------------------------------------------ file container
const MAGIC = new TextEncoder().encode('GFBAK1\n');
const SQLITE_MAGIC = new TextEncoder().encode('SQLite format 3\0');
const startsWith = (b: Uint8Array, m: Uint8Array) => b.length >= m.length && m.every((x, i) => b[i] === x);

export function packBackup(manifest: BackupManifest, dbBytes: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify(manifest));
  const out = new Uint8Array(MAGIC.length + 4 + head.length + dbBytes.length);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(MAGIC.length, head.length);
  out.set(head, MAGIC.length + 4);
  out.set(dbBytes, MAGIC.length + 4 + head.length);
  return out;
}

/** Splits a container; null when `bytes` is not one (or its header is malformed). */
export function unpackBackup(bytes: Uint8Array): { manifest: BackupManifest; dbBytes: Uint8Array } | null {
  if (!startsWith(bytes, MAGIC) || bytes.length < MAGIC.length + 4) return null;
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(MAGIC.length);
  const start = MAGIC.length + 4;
  if (len === 0 || start + len > bytes.length) return null;
  try {
    const m = JSON.parse(new TextDecoder().decode(bytes.subarray(start, start + len))) as BackupManifest;
    if (!m || typeof m.sha256 !== 'string' || typeof m.schemaVersion !== 'number' || typeof m.tableCounts !== 'object' || m.tableCounts === null) return null;
    return { manifest: m, dbBytes: bytes.subarray(start + len) };
  } catch { return null; }
}

// ------------------------------------------------------------------------------------------ FEN / move consistency
interface MoveRow { game_id: string; ply: number; side: string; fen_before: string; fen_after: string; uci: string; }

function positionOf(fen: string): Chess | null {
  const setup = parseFen(fen);
  if (setup.isErr) return null;
  const pos = Chess.fromSetup(setup.value);
  return pos.isErr ? null : pos.value;
}

/** Replays one game's moves; returns a problem description or null. Exported for tests. */
export function checkGameMoves(startingFen: string, currentFen: string, moves: MoveRow[]): string | null {
  if (moves.length === 0) {
    const start = positionOf(startingFen), current = positionOf(currentFen);
    return !start || !current || makeFen(start.toSetup()) !== makeFen(current.toSetup()) ? 'empty game has inconsistent positions' : null;
  }
  let prevAfter: string | null = null;
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i]!;
    if (m.ply !== i + 1) return `ply ${m.ply} found where ${i + 1} expected`;
    const pos = positionOf(m.fen_before);
    if (!pos) return `ply ${m.ply}: invalid fen_before`;
    if (i === 0) {
      const start = positionOf(startingFen);
      if (!start || makeFen(start.toSetup()) !== makeFen(pos.toSetup())) return 'first move does not start from starting_fen';
    } else if (m.fen_before !== prevAfter) return `ply ${m.ply}: fen_before does not follow the previous move`;
    if ((pos.turn === 'white' ? 'WHITE' : 'BLACK') !== m.side) return `ply ${m.ply}: wrong side`;
    const parsed = parseUci(String(m.uci).trim());
    if (!parsed || !isNormal(parsed)) return `ply ${m.ply}: unreadable move`;
    const move = normalizeMove(pos, parsed);
    if (!pos.isLegal(move)) return `ply ${m.ply}: illegal move ${m.uci}`;
    pos.play(move);
    if (makeFen(pos.toSetup()) !== m.fen_after) return `ply ${m.ply}: fen_after does not match the move`;
    prevAfter = m.fen_after;
  }
  if (currentFen !== prevAfter) return 'current_fen is not the last move\'s position';
  return null;
}

async function firstInconsistentGame(src: Db): Promise<{ gameId: string; problem: string } | null> {
  const games = await src.all<{ id: string; starting_fen: string; current_fen: string }>('SELECT id, starting_fen, current_fen FROM games');
  for (const g of games) {
    const moves = await src.all<MoveRow>(
      'SELECT game_id, ply, side, fen_before, fen_after, uci FROM game_moves WHERE game_id = ? ORDER BY ply', [g.id]);
    const problem = checkGameMoves(String(g.starting_fen), String(g.current_fen), moves);
    if (problem) return { gameId: g.id, problem };
  }
  return null;
}

/** Cloud/manual imports must prove the legality of user-owned study branches and exercise answers too. */
async function inconsistentResearch(src: Db): Promise<string | null> {
  for (const node of await src.all<{marks_json:string|null}>('SELECT marks_json FROM analysis_nodes')) {
    try { readStudyMarks(node.marks_json); } catch { return 'Analysis study contains invalid board marks'; }
  }
  const lineIsLegal = (fen: string, raw: unknown): boolean => {
    const pos = positionOf(fen);
    if (!pos || !Array.isArray(raw)) return false;
    for (const uci of raw) {
      const parsed = typeof uci === 'string' ? parseUci(uci) : undefined;
      if (!parsed || !isNormal(parsed)) return false;
      const move = normalizeMove(pos, parsed); if (!pos.isLegal(move)) return false; pos.play(move);
    }
    return true;
  };
  for (const study of await src.all<{ id: string; root_fen: string }>('SELECT id,root_fen FROM analysis_studies')) {
    const nodes = await src.all<{ id: string; study_id: string; parent_id: string | null; uci: string | null; san: string | null; fen: string }>('SELECT id,study_id,parent_id,uci,san,fen FROM analysis_nodes WHERE study_id=?', [study.id]);
    const roots = nodes.filter((node) => node.parent_id === null), byId = new Map(nodes.map((node) => [node.id, node]));
    if (roots.length !== 1 || roots[0]!.fen !== study.root_fen || !positionOf(study.root_fen)) return 'Analysis study has an invalid root';
    for (const node of nodes) {
      if (node.parent_id === null) continue;
      const parent = byId.get(node.parent_id), pos = parent ? positionOf(parent.fen) : null;
      const parsed = node.uci ? parseUci(node.uci) : undefined;
      if (!pos || !parsed || !isNormal(parsed)) return 'Analysis study has an invalid branch';
      const move = normalizeMove(pos, parsed);
      if (!pos.isLegal(move) || makeSan(pos, move) !== node.san) return 'Analysis study has an illegal move';
      pos.play(move);
      if (makeFen(pos.toSetup()) !== node.fen) return 'Analysis study position differs from its move';
      const seen = new Set([node.id]); let ancestor = parent;
      while (ancestor?.parent_id) { if (seen.has(ancestor.id)) return 'Analysis study has a cyclic branch'; seen.add(ancestor.id); ancestor = byId.get(ancestor.parent_id); }
      if (!ancestor || ancestor.id !== roots[0]!.id) return 'Analysis study branch does not reach its root';
    }
  }
  for (const exercise of await src.all<{ fen: string; solution_uci: string; source_node_id: string | null; source_study_id: string | null }>('SELECT fen,solution_uci,source_node_id,source_study_id FROM custom_exercises')) {
    let solution: unknown; try { solution = JSON.parse(exercise.solution_uci); } catch { return 'Custom exercise has an unreadable answer'; }
    if (!Array.isArray(solution) || !solution.length || !lineIsLegal(exercise.fen, solution)) return 'Custom exercise has an illegal answer';
    if (exercise.source_node_id) {
      const source = await src.get<{ fen: string; study_id: string }>('SELECT fen,study_id FROM analysis_nodes WHERE id=?', [exercise.source_node_id]);
      if (!source || source.fen !== exercise.fen || exercise.source_study_id && source.study_id !== exercise.source_study_id) return 'Custom exercise belongs to a different study position';
    }
  }
  for (const evaluation of await src.all<{ fen: string; source: string; pv_uci: string; evaluation_details: string | null; cp: number | null; mate: number | null; depth: number }>(
    'SELECT n.fen,e.source,e.pv_uci,e.evaluation_details,e.cp,e.mate,e.depth FROM study_evaluations e JOIN analysis_nodes n ON n.id=e.node_id')) {
    let pv: unknown; try { pv = JSON.parse(evaluation.pv_uci); } catch { return 'Study evaluation has an unreadable line'; }
    if (!lineIsLegal(evaluation.fen, pv)) return 'Study evaluation has an illegal line';
    if (evaluation.evaluation_details !== null) {
      try {
        const details = readStudyEvaluationDetails(evaluation.evaluation_details, evaluation.fen), first = details.lines[0]!;
        if (!analysisMatchesSource(details.engine, evaluation.source) || first.cp !== evaluation.cp || first.mate !== evaluation.mate
          || first.depth !== evaluation.depth || JSON.stringify(first.pvUci) !== JSON.stringify(pv)) return 'Study evaluation details do not match its saved score or source';
      } catch { return 'Study evaluation has an invalid candidate line'; }
    }
  }
  return null;
}

/** Only historical imports may bypass the two live-registration INSERT checks, inside a caller-owned transaction. */
export async function withRestoreInsertGuards<T>(db: Db, work: () => Promise<T>, inserting?: ReadonlySet<string>): Promise<T> {
  // Keep unrelated guards active and avoid reparsing the schema for empty tables.
  const guards = await db.all<{ name: string; sql: string; tbl_name: string }>("SELECT name,sql,tbl_name FROM sqlite_master WHERE type='trigger' AND name IN ('trg_casual_register','trg_casual_branch_plan','trg_completed_local_no_append','trg_local_register')");
  const removed: typeof guards = [];
  try {
    for (const guard of guards) {
      if (inserting && !inserting.has(guard.tbl_name)) continue;
      await db.exec(`DROP TRIGGER ${q(guard.name)}`);
      removed.push(guard);
    }
    return await work();
  } finally { for (const guard of removed) await db.exec(guard.sql); }
}

/** Sealed casual branches remain history: verify their removed moves too, not just the surviving mainline. */
async function firstInconsistentCasualArchive(src: Db): Promise<{ gameId: string; problem: string } | null> {
  const plays = await src.all<Record<string, unknown>>('SELECT c.*,g.source,g.starting_fen,g.player_color,g.time_control_increment_sec FROM casual_play c JOIN games g ON g.id=c.game_id');
  const bots = new Set(BOT_PRESETS.map((bot) => bot.id));
  for (const play of plays) {
    const gameId = String(play.game_id);
    const bad = (problem: string) => ({ gameId, problem });
    if (play.source !== 'IN_APP_COACHING' || !bots.has(String(play.bot_id)) || !Number.isInteger(play.hint_uses) || Number(play.hint_uses) < Number(play.free_hint_used)) return bad('invalid casual-game allowances');
    const branches = await src.all<Record<string, unknown>>('SELECT * FROM casual_branches WHERE game_id=?', [gameId]);
    if (branches.length > 3) return bad('more than three casual branches');
    for (const branch of branches) {
      if (branch.state !== 'DONE') return bad('unfinished casual branch');
      let archive: { game?: Record<string, unknown>; moves?: Array<MoveRow & { id?: string }>; autopsies?: Record<string, unknown>[]; journals?: Record<string, unknown>[]; attempts?: Record<string, unknown>[]; linkedMoves?: Record<string, unknown>[] };
      try { archive = JSON.parse(String(branch.branch_json)); } catch { return bad('unreadable casual archive'); }
      const moves = archive?.moves;
      const oldGame = archive?.game;
      if (!Array.isArray(moves) || moves.length < 1 || moves.length > 2 || !oldGame || oldGame.id !== gameId || oldGame.source !== play.source || oldGame.player_color !== play.player_color || oldGame.starting_fen !== play.starting_fen || oldGame.current_fen !== branch.original_fen) return bad('casual archive identity differs');
      const target = Number(branch.target_ply), from = Number(branch.from_ply);
      if (!Number.isInteger(target) || target < 0 || !Number.isInteger(from) || from - target !== moves.length || moves[0]?.side !== play.player_color || moves.some((move, index) => move.game_id !== gameId || move.ply !== target + index + 1 || typeof move.id !== 'string')) return bad('casual archive plies differ');
      const ids = new Set(moves.map((move) => move.id));
      if (ids.size !== moves.length) return bad('duplicate archived move IDs');
      const problem = checkGameMoves(String(branch.target_fen), String(branch.original_fen), moves.map((move, index) => ({ ...move, ply: index + 1 })));
      if (problem) return bad(`casual archive: ${problem}`);
      if (oldGame.white_clock_ms !== branch.original_white_ms || oldGame.black_clock_ms !== branch.original_black_ms) return bad('casual archive clocks differ');
      for (const side of ['white', 'black']) {
        const original = Number(branch[`original_${side}_ms`]), remaining = Number(branch[`target_${side}_ms`]);
        const credits = moves.filter((move) => move.side === side.toUpperCase()).length * Number(play.time_control_increment_sec) * 1000;
        if (!Number.isFinite(original) || !Number.isFinite(remaining) || remaining < 0 || remaining > original - credits) return bad('casual archive refunded clock time');
      }
      if (![archive.autopsies, archive.journals, archive.attempts, archive.linkedMoves].every(Array.isArray)) return bad('casual archive dependencies are missing');
      if (archive.autopsies!.some((row) => !ids.has(String(row.game_move_id))) || archive.journals!.some((row) => !ids.has(String(row.source_game_move_id)))) return bad('casual archive refers to another move');
      const journalIds = new Set(archive.journals!.map((row) => row.id));
      if (archive.attempts!.some((row) => !journalIds.has(row.journal_id)) || archive.linkedMoves!.some((row) => !ids.has(String(row.linked_terminal_move_id)))) return bad('casual archive has broken progress links');
    }
  }
  return null;
}

// ------------------------------------------------------------------------------------------ helpers
export async function listTables(db: Db): Promise<string[]> {
  // sqlite_master rowid order = creation order = FK dependency order for 001_initial.sql.
  const rows = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid");
  return rows.map((r) => String(r.name));
}

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

export async function tableCounts(db: Db): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const tables = await listTables(db);
  // Bound compound queries below SQLite's term limit and avoid a native round trip per table.
  for (let i = 0; i < tables.length; i += 64) {
    const group = tables.slice(i, i + 64);
    const counts = await db.all<{ idx: number; c: number }>(group.map((table, idx) =>
      `SELECT ${idx} AS idx, COUNT(*) AS c FROM ${q(table)}`).join(' UNION ALL '));
    if (counts.length !== group.length) throw new Error('Incomplete backup table counts');
    for (const row of counts) out[group[row.idx]!] = Number(row.c);
  }
  return out;
}

async function columnsOf(db: Db, table: string): Promise<Array<{ name: string; type: string }>> {
  const rows = await db.all<{ name: string; type: string }>(`PRAGMA table_info(${q(table)})`);
  return rows.map((r) => ({ name: String(r.name), type: String(r.type ?? '') }));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesContain(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  const first = needle[0]!;
  let i = haystack.indexOf(first);
  while (i !== -1 && i <= haystack.length - needle.length) {
    let ok = true;
    for (let j = 1; j < needle.length; j++) if (haystack[i + j] !== needle[j]) { ok = false; break; }
    if (ok) return true;
    i = haystack.indexOf(first, i + 1);
  }
  return false;
}

/** Tables (by name) that contain `secret` in any column, using SQL instr() on every column cast to TEXT. */
export async function tablesContaining(db: Db, secret: string): Promise<string[]> {
  if (!secret) return [];
  const hits: string[] = [];
  for (const t of await listTables(db)) {
    const cols = await columnsOf(db, t);
    if (cols.length === 0) continue;
    const where = cols.map((c) => `instr(CAST(${q(c.name)} AS TEXT), ?) > 0`).join(' OR ');
    const r = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${q(t)} WHERE ${where}`, cols.map(() => secret));
    if (Number(r?.c ?? 0) > 0) hits.push(t);
  }
  return hits;
}

async function userVersion(db: Db): Promise<number> {
  const r = await db.get<{ user_version: number }>('PRAGMA user_version');
  return Number(r?.user_version ?? 0);
}

async function populatedTables(db: Db, tables: string[]): Promise<string[]> {
  const populated: string[] = [];
  for (let i = 0; i < tables.length; i += 64) {
    const page = tables.slice(i, i + 64);
    const rows = await db.all<{ idx: number; occupied: number }>(page.map((table, idx) =>
      `SELECT ${idx} AS idx, EXISTS(SELECT 1 FROM ${q(table)}) AS occupied`).join(' UNION ALL '));
    if (rows.length !== page.length) throw new Error('Incomplete restore table probe');
    rows.forEach((row, idx) => {
      if (Number(row.idx) !== idx || ![0, 1].includes(Number(row.occupied))) throw new Error('Invalid restore table probe');
      if (Number(row.occupied)) populated.push(page[idx]!);
    });
  }
  return populated;
}

/** Delete Woodpecker parents first so cascading deletes respect lock guards. */
export async function wipeAllTables(db: Db, tables: string[]): Promise<void> {
  // The caller holds the write lease. Probe all tables together instead of sending
  // dozens of empty DELETE statements across the Android bridge on first login.
  const populated = await populatedTables(db, tables);
  await db.exec('PRAGMA defer_foreign_keys = ON');
  if (!populated.length) return;
  // Migration 005 forbids deleting a locked Woodpecker set row by row. The whole-database wipe is the one allowed exit, so the
  // guard is dropped and put back (same SQL, read from sqlite_master) inside the caller's transaction: a failure rolls both back.
  const guards = populated.includes('woodpecker_sets')
    ? await db.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_wp_no_delete_locked_set'")
    : [];
  for (const g of guards) await db.exec(`DROP TRIGGER ${q(g.name)}`);
  // Clear the two catalog indexes in bulk before removing their parent puzzles.
  // Otherwise SQLite cascades into hundreds of thousands of child rows individually.
  const catalogChildren = new Set(['puzzle_themes', 'puzzle_openings']);
  for (const t of populated) if (catalogChildren.has(t)) await db.run(`DELETE FROM ${q(t)}`);
  for (const t of populated) if (!catalogChildren.has(t)) await db.run(`DELETE FROM ${q(t)}`);
  for (const g of guards) await db.exec(g.sql);
  // Abort the transaction if a trigger populated an initially empty table.
  if ((await populatedTables(db, tables)).length) throw new Error('Incomplete restore cleanup');
}

// ------------------------------------------------------------------------------------------ service
export class BackupService {
  private readonly db: Db;
  private readonly secretStore: SecretStore;
  private readonly time: TimeSource;
  private readonly ids: IdSource;
  private readonly openBytes: (bytes: Uint8Array) => Promise<Db>;
  private readonly audit: AuditLogRepo;

  constructor(deps: BackupServiceDeps) {
    this.db = deps.db;
    this.secretStore = deps.secretStore;
    this.time = deps.time;
    this.ids = deps.ids;
    this.openBytes = deps.openBytes;
    this.audit = new AuditLogRepo(deps.db);
  }

  /** Called only after the platform's actual save/share hand-off returned ok===true. */
  async confirmExported(manifest?: Pick<BackupManifest,'sha256' | 'createdAt'>): Promise<{ savedAt:string }> {
    const savedAt=this.time.nowIso();
    await this.audit.insert(this.ids.newId(),'BACKUP_EXPORTED',{ confirmed:true,...(manifest ? { sha256:manifest.sha256,sourceCreatedAt:manifest.createdAt } : {}) },savedAt);
    return { savedAt };
  }
  async lastSuccessfulExport(): Promise<{ savedAt:string } | null> {
    const row=await this.db.get<{ created_at:string }>("SELECT created_at FROM audit_log WHERE event='BACKUP_EXPORTED' AND json_extract(detail,'$.confirmed')=1 ORDER BY created_at DESC,id DESC LIMIT 1");
    return row ? { savedAt:row.created_at } : null;
  }

  /**
   * Whole-database backup. Throws TOKEN_IN_DATABASE if the Lichess token appears anywhere in the file, and
   * ACTIVE_GAME_IN_PROGRESS while a game is ACTIVE: a mid-game backup restored later would be a takeback
   * (Invariant 2), so the only way to get a backup is to finish or resign first.
   */
  async exportBackup(): Promise<BackupFile> {
    return this.db.exclusive(async (db) => {
    const audit = new AuditLogRepo(db);
    const active = await db.get<{ id: string }>("SELECT id FROM games WHERE status = 'ACTIVE'");
    if (active) {
      try {
        await audit.insert(this.ids.newId(), 'BACKUP_EXPORT_REJECTED', { reason: 'ACTIVE_GAME_IN_PROGRESS', gameId: active.id }, this.time.nowIso());
      } catch { /* never mask the real error */ }
      throw new BackupError('ACTIVE_GAME_IN_PROGRESS', 'Finish or resign the game first: backups are not allowed while a game is in progress');
    }
    const token = await this.secretStore.get(LICHESS_TOKEN_KEY);
    if (token) {
      const hits = await tablesContaining(db, token);
      if (hits.length) throw new BackupError('TOKEN_IN_DATABASE', `Refusing to back up: the Lichess token was found in ${hits.join(', ')}`);
    }
    const createdAt = this.time.nowIso();
    await audit.insert(this.ids.newId(), 'BACKUP_GENERATED', { createdAt }, createdAt);
    const owner = await db.get<{ player_id:string; signed_in:number }>('SELECT player_id,signed_in FROM cloud_session WHERE id=1');
    if (owner && owner.signed_in !== 1)
      throw new BackupError('NATIVE_ACCOUNT_MISMATCH', 'Sign in before saving a backup.');
    let bytes = await db.exportBytes();
    let counts: Record<string, number>;
    if (owner || await db.get('SELECT 1 FROM cloud_accounts LIMIT 1')) {
      // Scope the entire file, including archived progress and sync metadata, on a disposable
      // copy. VACUUM removes old payloads from free pages and unused portions of live pages.
      const copy = await this.openBytes(bytes);
      try {
        await copy.exec('PRAGMA foreign_keys = ON');
        if (owner) await copy.run('DELETE FROM cloud_accounts WHERE player_id NOT IN (?,?)', [owner.player_id, 'legacy-' + owner.player_id]);
        else await copy.run('DELETE FROM cloud_accounts');
        if ((await copy.all('PRAGMA foreign_key_check')).length)
          throw new BackupError('BACKUP_INVALID','Could not isolate this account. No backup was saved.');
        await copy.exec('VACUUM');
        counts = await tableCounts(copy);
        bytes = await copy.exportBytes();
      } finally { await copy.close(); }
    } else counts = await tableCounts(db);
    // Also scan the raw file (covers free pages / leftovers that SQL cannot see).
    if (token && bytesContain(bytes, new TextEncoder().encode(token)))
      throw new BackupError('TOKEN_IN_DATABASE', 'Refusing to back up: the Lichess token was found in the database file');
    const manifest: BackupManifest = {
      schemaVersion: await userVersion(db), createdAt, tableCounts: counts, sha256: await sha256Hex(bytes),
    };
    const packed = packBackup(manifest, bytes);
    // The bare DB is a view into the returned container, avoiding a second retained whole-file buffer.
    return { bytes: packed, dbBytes: packed.subarray(packed.length - bytes.length), manifest };
    });
  }

  /**
   * Replaces all data with the backup's. Zero-takeback (Invariant 2) makes a restore a possible takeback, so it:
   *  - always verifies the manifest checksum (embedded in the file; a bare SQLite file needs `manifest` passed in),
   *  - rejects a backup that contains an ACTIVE game, and refuses while a game is ACTIVE on this phone,
   *  - re-checks every game: contiguous plies, legal moves, fen chain, current_fen = last fen_after,
   *  - validates PRAGMA user_version, table set, table counts, integrity and FK consistency; writes audit_log.
   * Note: the checksum catches damage, not a deliberately re-signed forgery; the consistency check and the
   * ACTIVE-game rule are what stop a doctored file from rewinding a game.
   */
  async restoreBackup(fileBytes: Uint8Array, manifestArg?: BackupManifest, cloudOptions: RestoreOptions = {}): Promise<RestoreResult> {
    const packed = unpackBackup(fileBytes);
    if (!packed && !startsWith(fileBytes, SQLITE_MAGIC)) {
      await this.reject('BACKUP_INVALID', { reason: 'not a backup file' });
      throw new BackupError('BACKUP_INVALID', 'Not a Chess Boy backup file');
    }
    const manifest = manifestArg ?? packed?.manifest;
    if (!manifest) {
      await this.reject('BACKUP_CHECKSUM_MISSING', {});
      throw new BackupError('BACKUP_CHECKSUM_MISSING', 'Backup has no checksum manifest; refusing to restore an unverifiable file');
    }
    const bytes = packed ? packed.dbBytes : fileBytes;
    const sha = await sha256Hex(bytes);
    if (manifest.sha256 !== sha || (packed && manifestArg && manifestArg.sha256 !== packed.manifest.sha256)) {
      await this.reject('BACKUP_CHECKSUM_MISMATCH', { expected: manifest.sha256, actual: sha });
      throw new BackupError('BACKUP_CHECKSUM_MISMATCH', 'Backup file is damaged (checksum mismatch)');
    }
    let src: Db;
    try { src = await this.openBytes(bytes); } catch (e) {
      await this.reject('BACKUP_INVALID', { error: e instanceof Error ? e.message : String(e) });
      throw new BackupError('BACKUP_INVALID', 'Not a Chess Boy backup file');
    }
    let closeAttempted = false;
    try {
      let found: number;
      try { found = await userVersion(src); } catch (e) {
        await this.reject('BACKUP_INVALID', { error: e instanceof Error ? e.message : String(e) });
        throw new BackupError('BACKUP_INVALID', 'Not a Chess Boy backup file');
      }
      const live = await userVersion(this.db);
      // The manifest describes the original file, not the temporary copy after migrations add/change tables.
      if (manifest.schemaVersion !== found) {
        await this.reject('BACKUP_INVALID', { reason: 'manifest schemaVersion differs', manifest: manifest.schemaVersion, found });
        throw new BackupError('BACKUP_INVALID', 'Backup manifest does not match its content');
      }
      const originalCounts = await tableCounts(src);
      if (JSON.stringify(Object.entries(originalCounts).sort()) !== JSON.stringify(Object.entries(manifest.tableCounts).sort())) {
        await this.reject('BACKUP_INVALID', { reason: 'table counts differ from manifest' });
        throw new BackupError('BACKUP_INVALID', 'Backup content does not match its manifest');
      }
      // An older backup is not refused: it is upgraded in this temporary copy (never in the live database), so a file made
      // by an earlier version can still be restored and a bad file cannot touch the data already on the phone.
      const needsMigration = found < SCHEMA_VERSION;
      if (needsMigration) {
        await migrate(src);
        found = await userVersion(src);
      }
      if (found !== SCHEMA_VERSION || live !== SCHEMA_VERSION) {
        await this.reject('SCHEMA_VERSION_MISMATCH', { found, expected: SCHEMA_VERSION, live });
        throw new BackupError('SCHEMA_VERSION_MISMATCH', `Backup schema version ${found} does not match app schema version ${SCHEMA_VERSION}`);
      }
      const liveTables = await listTables(this.db);
      const srcTables = await listTables(src);
      if (liveTables.join('|') !== srcTables.join('|')) {
        await this.reject('BACKUP_INVALID', { reason: 'table set differs', srcTables });
        throw new BackupError('BACKUP_INVALID', 'Backup tables do not match this app version');
      }
      const integrity = await src.all<Record<string, unknown>>('PRAGMA integrity_check');
      const fkProblems = await src.all('PRAGMA foreign_key_check');
      if (String(Object.values(integrity[0] ?? {})[0]) !== 'ok' || fkProblems.length > 0) {
        await this.reject('BACKUP_INVALID', { reason: 'integrity check failed', fkProblems: fkProblems.length });
        throw new BackupError('BACKUP_INVALID', 'Backup file failed the integrity check');
      }
      const activeInBackup = await src.get<{ id: string }>("SELECT id FROM games WHERE status = 'ACTIVE'");
      if (activeInBackup) {
        await this.reject('ACTIVE_GAME_IN_BACKUP', { gameId: activeInBackup.id });
        throw new BackupError('ACTIVE_GAME_IN_BACKUP', 'This backup contains a game that was still in progress; restoring it would be a takeback');
      }
      const bad = await firstInconsistentGame(src);
      if (bad) {
        await this.reject('BACKUP_INCONSISTENT', bad);
        throw new BackupError('BACKUP_INCONSISTENT', `Backup failed the game consistency check (game ${bad.gameId}: ${bad.problem})`);
      }
      const badArchive = await firstInconsistentCasualArchive(src);
      if (badArchive) {
        await this.reject('BACKUP_INCONSISTENT', badArchive);
        throw new BackupError('BACKUP_INCONSISTENT', `Backup failed the casual-game archive check (${badArchive.problem})`);
      }
      const invalidLocal = await src.get("SELECT l.game_id FROM local_play l JOIN games g ON g.id=l.game_id WHERE g.source<>'IN_APP_COACHING' OR EXISTS(SELECT 1 FROM casual_play c WHERE c.game_id=l.game_id) LIMIT 1");
      const invalidWatch = await src.get('SELECT w.id FROM watch_sessions w JOIN analysis_nodes n ON n.id=w.node_id WHERE n.study_id<>w.study_id LIMIT 1');
      if (invalidLocal || invalidWatch) throw new BackupError('BACKUP_INCONSISTENT', 'Backup contains inconsistent local play or watch-session ownership');
      const researchProblem = await inconsistentResearch(src);
      if (researchProblem) throw new BackupError('BACKUP_INCONSISTENT', researchProblem);
      const checkAccount = async (target: Db): Promise<void> => {
        // AccountService validates cloud snapshots separately; manual files must prove matching source ownership.
        if(cloudOptions.preserveCloudTables && !cloudOptions.manualAccount) return;
        type Owner = { player_id:string; google_subject:string };
        const ownerSql='SELECT a.player_id,a.google_subject FROM cloud_session s JOIN cloud_accounts a ON a.player_id=s.player_id WHERE s.id=1';
        const sourceOwner=await src.get<Owner>(ownerSql),targetOwner=await target.get<Owner>(ownerSql);
        if(sourceOwner && (!targetOwner || sourceOwner.player_id!==targetOwner.player_id || sourceOwner.google_subject!==targetOwner.google_subject)) throw new BackupError('BACKUP_ACCOUNT_MISMATCH','This backup belongs to a different Google account. Sign in to the account that made it.');
        if(targetOwner && !sourceOwner && !cloudOptions.manualAccount?.adoptLegacyData) throw new BackupError('LEGACY_BACKUP_CHOICE','This backup predates Google sign-in. Confirm that its saved progress should belong to the selected account.');
        if(targetOwner && !cloudOptions.manualAccount) throw new BackupError('ACCOUNT_RESTORE_REQUIRED','Restore this file through the signed-in account so its Google identity stays safe.');
        if(cloudOptions.manualAccount && targetOwner?.player_id!==cloudOptions.manualAccount.playerId) throw new BackupError('BACKUP_ACCOUNT_MISMATCH','The selected Google account changed before restoring this backup.');
      };
      await checkAccount(this.db);
      const token = await this.secretStore.get(LICHESS_TOKEN_KEY);
      if (token && (await tablesContaining(src, token)).length) {
        await this.reject('TOKEN_IN_DATABASE', {});
        throw new BackupError('TOKEN_IN_DATABASE', 'Backup contains the Lichess token; refusing to restore it');
      }
      const active = await this.db.get<{ id: string }>("SELECT id FROM games WHERE status = 'ACTIVE'");
      if (active) {
        await this.reject('ACTIVE_GAME_IN_PROGRESS', { gameId: active.id });
        throw new BackupError('ACTIVE_GAME_IN_PROGRESS', 'Finish or resign the active game before restoring a backup');
      }
      if (cloudOptions.bindPlayerId) performance.mark('restore:verified');
      await cloudOptions.beforeApply?.();

      return await this.db.transaction(async (tx) => {
        // Recheck after acquiring the write lease: a game may have started during validation.
        if (await tx.get("SELECT id FROM games WHERE status = 'ACTIVE'")) throw new BackupError('ACTIVE_GAME_IN_PROGRESS', 'Finish or resign the active game before restoring a backup');
        await checkAccount(tx);
        // Cloud validation is asynchronous: fence local content while holding the same write transaction as the replacement.
        await cloudOptions.assertTargetUnchanged?.(tx);
        const preserveCloudTables=cloudOptions.preserveCloudTables || !!cloudOptions.manualAccount;
        const bindPlayerId=cloudOptions.manualAccount?.playerId ?? cloudOptions.bindPlayerId;
        const copiedTables = preserveCloudTables ? liveTables.filter((table) => !table.startsWith('cloud_')) : liveTables;
        await wipeAllTables(tx, copiedTables);
        if (cloudOptions.bindPlayerId) performance.mark('restore:wiped');
        // Reuse verified SQLite counts only when the source has not been migrated.
        // Keep the membership boundary even when empty so pending locks are reapplied.
        const populated = new Set(!needsMigration
          ? copiedTables.filter(table => originalCounts[table]! > 0)
          : await populatedTables(src, copiedTables));
        const transfer = copiedTables.filter(t => populated.has(t) || t === 'woodpecker_set_puzzles');
        await withRestoreInsertGuards(tx, () => this.copyAll(src, transfer, tx), populated);
        if (bindPlayerId) {
          if (!preserveCloudTables || !(await tx.get('SELECT player_id FROM cloud_accounts WHERE player_id = ?', [bindPlayerId]))) throw new BackupError('BACKUP_INVALID', 'The account for this cloud save is missing');
          await tx.run('INSERT INTO cloud_session(id,player_id,signed_in) VALUES(1,?,1) ON CONFLICT(id) DO UPDATE SET player_id=excluded.player_id,signed_in=1', [bindPlayerId]);
        }
        const now = this.time.nowIso();
        await cloudOptions.saveSnapshot?.(tx);
        if(cloudOptions.manualAccount) {
          // Import only the selected owner's deferred pre-Google save. Never replace an
          // existing local archive or import credentials, sync state or other identities.
          const legacyId = 'legacy-' + cloudOptions.manualAccount.playerId;
          const archived = await readSnapshotPayload(src, legacyId);
          if (archived !== undefined && await src.get('SELECT 1 FROM cloud_session WHERE id=1 AND player_id=?',[cloudOptions.manualAccount.playerId])) {
            if (JSON.parse(archived)?.playerId !== legacyId)
              throw new BackupError('BACKUP_INVALID','The older games in this file do not match your account.');
            await tx.run('INSERT OR IGNORE INTO cloud_accounts(player_id,google_subject,name,last_seen_at) VALUES(?,?,?,?)',[legacyId,'local:' + legacyId,'Games before Google sign-in',now]);
            await writeSnapshotPayload(tx, legacyId, archived, true);
          }
          await tx.run('INSERT INTO cloud_sync_state(player_id,restore_pending) VALUES(?,1) ON CONFLICT(player_id) DO UPDATE SET restore_pending=1',[cloudOptions.manualAccount.playerId]);
          await tx.run("INSERT INTO cloud_outbox(player_id,operation_key,revision,created_at) VALUES(?,'save',1,?) ON CONFLICT(player_id,operation_key) DO UPDATE SET revision=cloud_outbox.revision+1",[cloudOptions.manualAccount.playerId,now]);
        }
        await new AuditLogRepo(tx).insert(this.ids.newId(), 'BACKUP_RESTORED', {
          schemaVersion: found, sha256: sha, sourceCreatedAt: manifest.createdAt ?? null,
        }, now);
        // Complete the receipt and dispose of the temporary database before committing.
        // If either fails the transaction must leave the player's existing data untouched.
        const counts = await tableCounts(tx);
        // A trigger can silently ignore a row. Check the actual destination
        // before committing, including labels that aren't derivable from themes.
        const expected = needsMigration ? await tableCounts(src) : originalCounts;
        for (const name of ['puzzles', 'puzzle_themes', 'puzzle_openings']) {
          if (counts[name] !== expected[name]) throw new BackupError('BACKUP_INVALID', 'Incomplete puzzle restore');
        }
        closeAttempted = true;
        await src.close();
        return { schemaVersion: found, tableCounts: counts, restoredActiveGameId: null };
      });
    } finally {
      if (!closeAttempted) await src.close();
    }
  }

  /**
   * FR-DATA-03: empties every table, vacuums the file, and erases the Lichess token from SecretStore.
   * Delete-all must not be an escape hatch from a live game (Invariant 2): while a game is ACTIVE it throws
   * ACTIVE_GAME_IN_PROGRESS unless `opts.resignActiveGame` is set (the UI asks the player to confirm), in which
   * case the game is first completed as a resignation (a loss for the player), clocks frozen, in the same transaction.
   * Note: shipped content tables (puzzles, content_items, tablebase_verified) are emptied too.
   */
  async deleteAllData(secretStore: SecretStore = this.secretStore, opts: DeleteAllOptions = {}): Promise<void> {
    const tables = await listTables(this.db);
    await this.db.transaction(async (tx) => {
      const active = await tx.get<{ id: string; player_color: string }>("SELECT id, player_color FROM games WHERE status = 'ACTIVE'");
      if (active) {
        if (!opts.resignActiveGame) {
          throw new BackupError('ACTIVE_GAME_IN_PROGRESS', 'Resign the game in progress first: delete-all is not allowed to end a live game silently');
        }
        const now = this.time.nowIso();
        const result = active.player_color === 'WHITE' ? '0-1' : '1-0';
        await tx.run(
          `UPDATE games SET status = 'COMPLETED', result = ?, termination_reason = 'RESIGNATION', completed_at = ?, clock_running_since = NULL
           WHERE id = ? AND status = 'ACTIVE'`, [result, now, active.id]);
        await new AuditLogRepo(tx).insert(this.ids.newId(), 'GAME_RESIGNED_FOR_DELETE_ALL', { gameId: active.id, result }, now);
      }
      await wipeAllTables(tx, tables);
    });
    await this.db.exec('VACUUM'); // drop deleted pages from the file
    await secretStore.remove(LICHESS_TOKEN_KEY);
  }

  // ---------------------------------------------------------------- internals

  private async reject(reason: string, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.audit.insert(this.ids.newId(), 'BACKUP_RESTORE_REJECTED', { reason, ...detail }, this.time.nowIso());
    } catch { /* never mask the real error */ }
  }

  /**
   * Copies rows table by table in creation order. Woodpecker lock triggers forbid inserting a locked set or
   * adding puzzles to one, so sets are inserted unlocked and their original locked_at is re-applied after
   * their puzzle lists are copied (before woodpecker_cycles, which require a locked set).
   */
  private async copyAll(src: Db, tables: string[], target: Db): Promise<void> {
    let jsonAvailable: boolean | undefined;
    // Avoid a native round trip per small table. The source is immutable and
    // independent of the transaction. Flush before any dependent target work.
    const batch: Array<{ statement: string; values: unknown[] }> = [];
    let bytes = 0;
    const flush = async (): Promise<void> => {
      if (!batch.length) return;
      await target.runBatch!(batch.splice(0));
      bytes = 0;
    };
    const insert = async (statement: string, values: unknown[]): Promise<void> => {
      if (!target.runBatch || values.some(v => v !== null && typeof v === 'object')) {
        await flush();
        await target.run(statement, values);
        return;
      }
      const row = { statement, values };
      const size = new TextEncoder().encode(JSON.stringify(row)).length + 1;
      // Keep batches below the existing 512 KiB bridge budget, including JSON framing.
      const limit = 512 * 1024 - 2;
      if (bytes + size > limit) await flush();
      if (size > limit) { await target.run(statement, values); return; }
      batch.push(row);
      bytes += size;
    };
    // Read the table definitions together and reuse the column metadata for key order.
    const schemas = new Map((await src.all<{ name: string; sql: string }>(
      "SELECT name,sql FROM sqlite_master WHERE type='table'"
    )).map(row => [row.name, row.sql]));
    const pendingLocks: Array<{ id: unknown; lockedAt: unknown }> = [];
    for (const t of tables) {
      if (t === 'cloud_snapshots') {
        await flush();
        for (const { player_id } of await src.all<{ player_id: string }>('SELECT player_id FROM cloud_snapshots')) {
          const payload = await readSnapshotPayload(src, player_id);
          if (payload === undefined) throw new BackupError('BACKUP_INVALID', 'A saved account is missing.');
          await writeSnapshotPayload(target, player_id, payload);
        }
        continue;
      }
      const started = performance.now();
      const info = await src.all<{ name: string; pk: number }>(`PRAGMA table_info(${q(t)})`);
      const cols = info.map(c => c.name);
      if (cols.length === 0) continue;
      const bindRows = Math.max(1, Math.floor(900 / cols.length));
      // One JSON parameter avoids thousands of bridge round trips for legacy catalogs.
      const catalog = t === 'puzzles' || t === 'puzzle_themes' || t === 'puzzle_openings' ||
        t === 'content_items' || t === 'middlegame_exercises' || t === 'repertoire_nodes';
      if (catalog && jsonAvailable === undefined) {
        try {
          jsonAvailable = (await target.get<{ ok: number }>("SELECT json_extract(value,'$[0]') AS ok FROM json_each('[[1]]')"))?.ok === 1;
        } catch (error) {
          if (!/no such (table|function|module): (json_each|json_extract)/i.test(String(error))) throw error;
          jsonAvailable = false;
        }
      }
      const useJson = catalog && jsonAvailable;
      // Lesson text can be much wider than puzzle rows. Keep the existing byte
      // limit and parameter fallback for large or non-JSON-safe pages.
      const chunk = useJson ? (t === 'content_items' || t === 'middlegame_exercises' ? 128 : 2048) : bindRows;
      const colList = cols.map(q).join(', ');
      const one = `(${cols.map(() => '?').join(', ')})`;
      const keyCols = /\bWITHOUT\s+ROWID\b/i.test(schemas.get(t) ?? '')
        ? info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name)
        : ['rowid'];
      const keys = keyCols.map(q).join(',');
      let last: unknown[] | null = null;
      for (;;) {
        const slice: Record<string, unknown>[] = await src.all(`SELECT ${keyCols.length === 1 && keyCols[0] === 'rowid' ? 'rowid AS __backup_rowid,' : ''}* FROM ${q(t)} ${last ? `WHERE (${keys}) > (${keyCols.map(() => '?').join(',')})` : ''} ORDER BY ${keys} LIMIT ?`, [...(last ?? []), chunk]);
        if (!slice.length) break;
        if (t === 'woodpecker_sets') for (const r of slice) if (r.locked_at != null) pendingLocks.push({ id: r.id, lockedAt: r.locked_at });
        const values = slice.map(r => cols.map(c => t === 'woodpecker_sets' && c === 'locked_at' ? null : (r[c] ?? null)));
        // SQLite JSON can truncate embedded NULs and change numeric precision. Route
        // those pages, blobs and oversized messages through the original bind path.
        const safe = useJson && values.every(row => row.every(v => v === null ||
          (typeof v === 'string' && !/[\u0000\uD800-\uDFFF]/u.test(v)) ||
          (typeof v === 'number' && Number.isSafeInteger(v) && !Object.is(v, -0))));
        const payload = safe ? JSON.stringify(values) : undefined;
        if (payload && new TextEncoder().encode(payload).length <= 512 * 1024) {
          const fields = cols.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ');
          await insert(`INSERT INTO ${q(t)} (${colList}) SELECT ${fields} FROM json_each(?)`, [payload]);
        } else {
          for (let i = 0; i < values.length; i += bindRows) {
            const page = values.slice(i, i + bindRows);
            await insert(`INSERT INTO ${q(t)} (${colList}) VALUES ${page.map(() => one).join(', ')}`, page.flat());
          }
        }
        const tail = slice[slice.length - 1]!;
        last = keyCols.map((column) => column === 'rowid' ? tail.__backup_rowid : tail[column]);
        if (slice.length < chunk) break;
      }
      // Only report slow tables, never their contents.
      if (performance.now() - started >= 250) performance.measure('copy:' + t, { start: started });
      if (t === 'woodpecker_set_puzzles') {
        await flush();
        for (const l of pendingLocks) await target.run('UPDATE woodpecker_sets SET locked_at = ? WHERE id = ?', [l.lockedAt, l.id]);
        pendingLocks.length = 0;
      }
    }
    await flush();
    for (const l of pendingLocks) await target.run('UPDATE woodpecker_sets SET locked_at = ? WHERE id = ?', [l.lockedAt, l.id]);
  }
}
