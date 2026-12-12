// Opening Warfare Lab extras: blitz Line-Test presets built from the repertoire (FR-OPEN-06) and the Human-Killer
// Novelty Lab (FR-OPEN-08).
//
// Line-Test: every root-to-leaf path of an active arsenal is a line. A LINE_TEST game starts from the line's first
// position; while the game follows the line the engine replies with the line's own moves (book), so the player is tested
// on the whole line at speed. After the game the first deviation (who left the line, the book move, its briefing idea)
// is reported.
//
// Novelty Lab (PROPOSED parameters, all configurable): best-first (most played lines first) over the ECO subtree up to
// game ply 14 using the authenticated Lichess Opening Explorer (cached) in the rating band player .. player+400; a player
// move qualifies when it scores > 60% for the mover over >= 20 games and the on-device engine rates the resulting
// position at least -0.20 for the mover. Positive advantages are retained. Opponent nodes expand their 3 most played replies,
// player nodes their qualifying / most played moves. The scan is paginated (40 lookups a page, 400 in total) so it can run
// as a cancellable background job. Online only.
import type { Db, IdSource, TimeSource } from '../shared/platform';
import type { AnalysisProvider, ExplorerPort } from '../shared/ports';
import type { Color, SearchLimits } from '../shared/types';
import { lineCp } from './complexityIndex';
import { positionFromFen, uciToMove } from './featureExtractor';
import { makeFen } from 'chessops/fen';
import { parseSan, makeSan } from 'chessops/san';
import { makeUci } from 'chessops/util';
import { arsenalRetention, getNode, getRepertoire, getRepertoireNodes, inheritRepertoireProgress, playUci, upsertNode, type RepertoireNodeRow } from './srsScheduler';
import { readSavedTrapAlerts } from './trapAlerts';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const normFen = (fen: string) => fen.trim().split(/\s+/).slice(0, 4).join(' ');
const sideOf = (fen: string): Color => (fen.split(' ')[1] === 'b' ? 'BLACK' : 'WHITE');
const plyOf = (fen: string) => ((Number(fen.split(' ')[5] ?? '1') || 1) - 1) * 2 + (sideOf(fen) === 'BLACK' ? 1 : 0);

interface NodeRow { id: string; repertoire_id: string; parent_id: string | null; fen_before: string; fen_after: string; uci: string; san: string; ply: number; is_player_move: number; concept_briefing: string; srs_next_review_at: string }
type LineReviewMove = Pick<NodeRow, 'uci' | 'san' | 'concept_briefing'>;
const REPERTOIRE_LEAF_PRUNED = 'REPERTOIRE_LEAF_PRUNED';

export interface RepertoireTreeNode {
  id: string; parentId: string | null; fenBefore: string; fenAfter: string; uci: string; san: string; playerMove: boolean; note: string | null;
  traps?: string[];
}

function treeNode(node: RepertoireNodeRow): RepertoireTreeNode {
  return { id: node.id, parentId: node.parent_id, fenBefore: node.fen_before, fenAfter: node.fen_after,
    uci: node.uci, san: node.san, playerMove: node.is_player_move === 1, note: node.notes, traps: readSavedTrapAlerts(node.trap_alerts) };
}

export async function repertoireTree(db: Db, repertoireId: string): Promise<RepertoireTreeNode[]> {
  if (!await getRepertoire(db, repertoireId)) throw new Error('This opening set was not found.');
  return (await getRepertoireNodes(db, repertoireId)).map(treeNode);
}

export async function addTreeMove(db: Db, ids: IdSource, time: TimeSource, repertoireId: string,
  input: { parentId: string | null; uci: string }): Promise<RepertoireTreeNode> {
  return db.transaction(async (tx) => {
    const repertoire = await getRepertoire(tx, repertoireId);
    if (!repertoire) throw new Error('This opening set was not found.');
    const parent = input.parentId === null ? null : await getNode(tx, input.parentId);
    if (input.parentId !== null && parent?.repertoire_id !== repertoireId) throw new Error('Choose a move from this opening set first.');
    const fenBefore = parent?.fen_after ?? START_FEN;
    const move = playUci(positionFromFen(fenBefore), input.uci);
    if (!move) throw new Error('That move is illegal in this position.');
    const result = await upsertNode(tx, ids, time, { repertoireId, parentId: input.parentId, fenBefore, uci: move.uci,
      playerColor: repertoire.color });
    const node = await getNode(tx, result.id);
    if (!node || node.fen_before !== fenBefore) throw new Error('This move is already saved from a different starting position.');
    if (result.created) {
      if (node.is_player_move) await inheritRepertoireProgress(tx, repertoireId, new Set([node.id]));
      await tx.run('UPDATE repertoires SET version = version + 1, updated_at = ? WHERE id = ?', [time.nowIso(), repertoireId]);
    }
    return treeNode(node);
  });
}

export async function saveTreeNote(db: Db, time: TimeSource, repertoireId: string, nodeId: string, note: string): Promise<void> {
  await db.transaction(async (tx) => {
    const node = await getNode(tx, nodeId);
    if (node?.repertoire_id !== repertoireId) throw new Error('Choose a move from this opening set first.');
    const value = note.trim() || null;
    if (node.notes === value) return;
    await tx.run('UPDATE repertoire_nodes SET notes = ? WHERE id = ?', [value, nodeId]);
    await tx.run('UPDATE repertoires SET version = version + 1, updated_at = ? WHERE id = ?', [time.nowIso(), repertoireId]);
  });
}

export async function saveTreeTrap(db: Db, time: TimeSource, repertoireId: string, nodeId: string, alerts: string[]): Promise<void> {
  if (!Array.isArray(alerts) || !alerts.every((alert) => typeof alert === 'string')) throw new Error('Enter the opening traps as text.');
  const cleaned = [...new Set(alerts.map((alert) => alert.trim()).filter(Boolean))];
  await db.transaction(async (tx) => {
    const node = await getNode(tx, nodeId);
    if (node?.repertoire_id !== repertoireId) throw new Error('Choose a move from this opening set first.');
    if (!node.is_player_move) throw new Error('Add trap alerts to positions where it is your side’s turn.');
    if (JSON.stringify(readSavedTrapAlerts(node.trap_alerts)) === JSON.stringify(cleaned)) return;
    await tx.run('UPDATE repertoire_nodes SET trap_alerts = ? WHERE id = ?', [JSON.stringify(cleaned), nodeId]);
    await tx.run('UPDATE repertoires SET version = version + 1, updated_at = ? WHERE id = ?', [time.nowIso(), repertoireId]);
  });
}

/** Prunes one last move. Its saved recall evidence and Line-Test report path remain in the audit record. */
export async function pruneTreeLeaf(db: Db, ids: IdSource, time: TimeSource, repertoireId: string, nodeId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const node = await getNode(tx, nodeId);
    if (!node && await tx.get(`SELECT 1 FROM audit_log WHERE event = ? AND json_extract(detail, '$.node.id') = ?
      AND json_extract(detail, '$.node.repertoire_id') = ?`, [REPERTOIRE_LEAF_PRUNED, nodeId, repertoireId])) return;
    if (node?.repertoire_id !== repertoireId) throw new Error('Choose a move from this opening set first.');
    if (await tx.get('SELECT 1 FROM repertoire_nodes WHERE parent_id = ? LIMIT 1', [nodeId])) throw new Error('Only the last move of a line can be removed.');
    const game = await tx.get<{ id: string }>("SELECT id FROM games WHERE status = 'ACTIVE' AND source = 'IN_APP_LINE_TEST'");
    if (game && await lineTestFor(tx, game.id) === nodeId) throw new Error('Finish your opening line test before removing this move.');
    const path = (await pathTo(tx, nodeId)).map(({ uci, san, concept_briefing }): LineReviewMove => ({ uci, san, concept_briefing }));
    const reviews = await tx.all('SELECT * FROM srs_review_log WHERE repertoire_node_id = ?', [nodeId]);
    const shocks = await tx.all<{ id: string }>('SELECT id FROM shock_drills WHERE repertoire_node_id = ?', [nodeId]);
    const changedAt = time.nowIso();
    await tx.run('INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)',
      [ids.newId(), REPERTOIRE_LEAF_PRUNED, JSON.stringify({ node, path, reviews, shockDrillIds: shocks.map(({ id }) => id) }), changedAt]);
    // The guarded delete prevents cascading into any continuation, including one added after a stale view was opened.
    const result = await tx.run(`DELETE FROM repertoire_nodes WHERE id = ? AND repertoire_id = ?
      AND NOT EXISTS (SELECT 1 FROM repertoire_nodes WHERE parent_id = ?)`, [nodeId, repertoireId, nodeId]);
    if (result.changes < 1) throw new Error('This line changed. Reopen it before removing the last move.');
    await arsenalRetention(tx, time, undefined, repertoireId);
    await tx.run('UPDATE repertoires SET version = version + 1, updated_at = ? WHERE id = ?', [changedAt, repertoireId]);
  });
}

async function pathTo(db: Db, leafId: string): Promise<NodeRow[]> {
  const path: NodeRow[] = [];
  let cur = await db.get<NodeRow>('SELECT * FROM repertoire_nodes WHERE id = ?', [leafId]);
  while (cur) {
    path.unshift(cur);
    cur = cur.parent_id ? await db.get<NodeRow>('SELECT * FROM repertoire_nodes WHERE id = ?', [cur.parent_id]) : undefined;
  }
  return path;
}

export function formatSanLine(startFen: string, sans: string[], max = 10): string {
  let ply = plyOf(startFen);
  const out: string[] = [];
  for (const s of sans.slice(0, max)) {
    if (ply % 2 === 0) out.push(`${ply / 2 + 1}.${s}`);
    else out.push(out.length === 0 ? `${(ply + 1) / 2}...${s}` : s);
    ply++;
  }
  return out.join(' ') + (sans.length > max ? ' …' : '');
}

export interface LineTestOption { lineId: string; name: string; startingFen: string; playerColor: Color; plies: number; repertoireId: string }

/** FR-OPEN-06: repertoire lines (root → leaf), due / least-reviewed lines first. */
export async function lineTestOptions(db: Db, limit = 30): Promise<LineTestOption[]> {
  const reps = await db.all<{ id: string; name: string; color: Color }>('SELECT id, name, color FROM repertoires WHERE is_active = 1 ORDER BY created_at, rowid');
  const out: Array<LineTestOption & { due: string }> = [];
  for (const r of reps) {
    const leaves = await db.all<{ id: string }>(
      'SELECT n.id FROM repertoire_nodes n WHERE n.repertoire_id = ? AND NOT EXISTS (SELECT 1 FROM repertoire_nodes c WHERE c.parent_id = n.id) ORDER BY n.rowid', [r.id]);
    for (const l of leaves) {
      const path = await pathTo(db, l.id);
      if (!path.length) continue;
      const due = path.filter((n) => n.is_player_move).map((n) => n.srs_next_review_at).sort()[0] ?? '9999';
      out.push({ lineId: l.id, repertoireId: r.id, name: `${r.name}: ${formatSanLine(path[0]!.fen_before, path.map((n) => n.san))}`, startingFen: path[0]!.fen_before, playerColor: r.color, plies: path.length, due });
    }
  }
  return out.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0)).slice(0, limit).map(({ due: _d, ...o }) => o);
}

export const LINE_TEST_EVENT = 'LINE_TEST_STARTED';

export async function recordLineTest(db: Db, id: string, gameId: string, lineId: string, nowIso: string): Promise<void> {
  if (!await db.get(`SELECT 1 FROM repertoire_nodes n JOIN repertoires r ON r.id = n.repertoire_id
    WHERE n.id = ? AND r.is_active = 1 AND NOT EXISTS (SELECT 1 FROM repertoire_nodes WHERE parent_id = n.id)`, [lineId])) {
    throw new Error('This opening line is no longer available. Choose a line again.');
  }
  await db.run('INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)', [id, LINE_TEST_EVENT, JSON.stringify({ gameId, lineId }), nowIso]);
}

export async function lineTestFor(db: Db, gameId: string): Promise<string | null> {
  const rows = await db.all<{ detail: string }>('SELECT detail FROM audit_log WHERE event = ? ORDER BY created_at DESC, rowid DESC', [LINE_TEST_EVENT]);
  for (const r of rows) {
    try { const d = JSON.parse(r.detail) as { gameId?: string; lineId?: string }; if (d.gameId === gameId && d.lineId) return d.lineId; } catch { /* skip */ }
  }
  return null;
}

/**
 * Book move for the engine in a LINE_TEST game: while every position so far matches the line, return the line's next
 * move (only when it is the engine's turn). `history` = all FENs of the game, starting position first.
 */
export async function lineTestBookMove(db: Db, lineId: string, history: readonly string[], engineColor: Color): Promise<string | null> {
  const path = await pathTo(db, lineId);
  if (!path.length) return null;
  const lineFens = [path[0]!.fen_before, ...path.map((n) => n.fen_after)].map(normFen);
  const h = history.length;
  if (h > path.length) return null;
  for (let i = 0; i < h; i++) if (normFen(history[i]!) !== lineFens[i]) return null;
  const next = path[h - 1];
  if (!next || sideOf(next.fen_before) !== engineColor) return null;
  return next.uci;
}

export interface LineTestReport {
  gameId: string; lineId: string; exitPly: number | null; deviatedBy: 'PLAYER' | 'OPPONENT' | 'NONE'; playedSan?: string; bookSan?: string; idea?: string;
  completedLine: boolean;
}

async function lineReviewPath(db: Db, lineId: string): Promise<LineReviewMove[]> {
  const current = await pathTo(db, lineId);
  if (current.length) return current;
  const archived = await db.get<{ path: string | null }>(`SELECT json_extract(detail, '$.path') AS path FROM audit_log
    WHERE event = ? AND json_extract(detail, '$.node.id') = ? AND json_type(detail, '$.path') = 'array'
    ORDER BY created_at DESC, rowid DESC LIMIT 1`, [REPERTOIRE_LEAF_PRUNED, lineId]);
  if (!archived?.path) return [];
  const path: unknown = JSON.parse(archived.path);
  const isReviewMove = (move: unknown): move is LineReviewMove => {
    const item = move as Partial<LineReviewMove> | null;
    return typeof item?.uci === 'string' && typeof item.san === 'string' && typeof item.concept_briefing === 'string';
  };
  return Array.isArray(path) && path.every(isReviewMove) ? path : [];
}

/** First deviation of a LINE_TEST game from its line (FR-OPEN-06). */
export async function lineTestReport(db: Db, gameId: string, lineId: string): Promise<LineTestReport> {
  const g = await db.get<{ player_color: Color }>('SELECT player_color FROM games WHERE id = ?', [gameId]);
  if (!g) throw new Error('Unknown game');
  const path = await lineReviewPath(db, lineId);
  if (!path.length) return { gameId, lineId, exitPly: null, deviatedBy: 'NONE', completedLine: false };
  const moves = await db.all<{ ply: number; uci: string; san: string; side: Color }>('SELECT ply, uci, san, side FROM game_moves WHERE game_id = ? ORDER BY ply', [gameId]);
  for (let i = 0; i < path.length; i++) {
    const m = moves[i];
    if (!m) return { gameId, lineId, exitPly: null, deviatedBy: 'NONE', completedLine: false };
    if (m.uci !== path[i]!.uci) {
      let idea: string | undefined;
      try { const b = JSON.parse(path[i]!.concept_briefing) as { summary?: string }; idea = b.summary || undefined; } catch { idea = undefined; }
      return { gameId, lineId, exitPly: m.ply, deviatedBy: m.side === g.player_color ? 'PLAYER' : 'OPPONENT', playedSan: m.san, bookSan: path[i]!.san, ...(idea ? { idea } : {}), completedLine: false };
    }
  }
  return { gameId, lineId, exitPly: null, deviatedBy: 'NONE', completedLine: true };
}

// ------------------------------------------------------------------------------------------------ Novelty Lab
/** ECO family roots (main line that opens each ECO range; verified legal by the resolver). */
const ECO_ROOTS: Array<{ from: string; to: string; san: string }> = [
  { from: 'A04', to: 'A09', san: 'Nf3' }, { from: 'A10', to: 'A39', san: 'c4' }, { from: 'A40', to: 'A44', san: 'd4' },
  { from: 'A45', to: 'A49', san: 'd4 Nf6' }, { from: 'A50', to: 'A79', san: 'd4 Nf6 c4' }, { from: 'A80', to: 'A99', san: 'd4 f5' },
  { from: 'B00', to: 'B00', san: 'e4' }, { from: 'B01', to: 'B01', san: 'e4 d5' }, { from: 'B02', to: 'B05', san: 'e4 Nf6' },
  { from: 'B06', to: 'B06', san: 'e4 g6' }, { from: 'B07', to: 'B09', san: 'e4 d6 d4 Nf6' }, { from: 'B10', to: 'B19', san: 'e4 c6' },
  { from: 'B20', to: 'B99', san: 'e4 c5' }, { from: 'C00', to: 'C19', san: 'e4 e6' }, { from: 'C20', to: 'C29', san: 'e4 e5' },
  { from: 'C30', to: 'C39', san: 'e4 e5 f4' }, { from: 'C40', to: 'C41', san: 'e4 e5 Nf3' }, { from: 'C42', to: 'C43', san: 'e4 e5 Nf3 Nf6' },
  { from: 'C44', to: 'C49', san: 'e4 e5 Nf3 Nc6' }, { from: 'C50', to: 'C59', san: 'e4 e5 Nf3 Nc6 Bc4' }, { from: 'C60', to: 'C99', san: 'e4 e5 Nf3 Nc6 Bb5' },
  { from: 'D00', to: 'D05', san: 'd4 d5' }, { from: 'D06', to: 'D69', san: 'd4 d5 c4' }, { from: 'D70', to: 'D99', san: 'd4 Nf6 c4 g6 Nc3 d5' },
  { from: 'E00', to: 'E09', san: 'd4 Nf6 c4 e6' }, { from: 'E10', to: 'E19', san: 'd4 Nf6 c4 e6 Nf3' }, { from: 'E20', to: 'E59', san: 'd4 Nf6 c4 e6 Nc3 Bb4' },
  { from: 'E60', to: 'E99', san: 'd4 Nf6 c4 g6' },
];

export class NoveltyInputError extends Error {}

export function playSanLine(sans: string[], startFen = START_FEN): { fen: string; uci: string[]; san: string[] } {
  const pos = positionFromFen(startFen);
  const uci: string[] = []; const san: string[] = [];
  for (const raw of sans) {
    const tok = raw.replace(/^\d+\.(\.\.)?/, '').trim();
    if (!tok) continue;
    const mv = parseSan(pos, tok);
    if (!mv) throw new NoveltyInputError(`"${tok}" is not a legal move here`);
    san.push(makeSan(pos, mv)); uci.push(makeUci(mv)); pos.play(mv);
  }
  return { fen: makeFen(pos.toSetup()), uci, san };
}

/** ECO code, FEN or SAN move list → root position. */
export function resolveEcoRoot(input: string): { fen: string; sanLine: string[]; label: string } {
  const t = input.trim();
  if (!t) throw new NoveltyInputError('Enter an ECO code (e.g. C50) or the moves (e.g. 1.e4 e5 2.Nf3)');
  if (t.includes('/')) { positionFromFen(t); return { fen: t, sanLine: [], label: 'custom position' }; }
  if (/^[A-E]\d\d$/i.test(t)) {
    const code = t.toUpperCase();
    const root = ECO_ROOTS.find((r) => code >= r.from && code <= r.to && r.from[0] === code[0]);
    if (!root) throw new NoveltyInputError(`No family root is known for ${code}; enter the moves instead (e.g. 1.e4 e5 2.Nf3)`);
    const p = playSanLine(root.san.split(' '));
    return { fen: p.fen, sanLine: p.san, label: code };
  }
  const p = playSanLine(t.replace(/\d+\.(\.\.)?/g, ' ').split(/\s+/).filter(Boolean));
  return { fen: p.fen, sanLine: p.san, label: p.san.join(' ') };
}

export const LICHESS_RATING_BUCKETS = [0, 1000, 1200, 1400, 1600, 1800, 2000, 2200, 2500] as const;

/** Explorer rating buckets overlapping [rating, rating + up]. */
export function ratingBand(rating: number, up = 400): number[] {
  const out: number[] = [];
  LICHESS_RATING_BUCKETS.forEach((b, i) => {
    const next = LICHESS_RATING_BUCKETS[i + 1] ?? 4000;
    if (b < rating + up && next > rating) out.push(b);
  });
  return out;
}

export interface NoveltyOptions {
  explorer: ExplorerPort; analysis: AnalysisProvider | null; playerRating: number; playerColor?: Color | null;
  bandUp?: number; maxPly?: number;
  /** Lower edge of the sound band: the mover's eval must be >= -soundCp (default 20 = -0.20). */
  soundCp?: number;
  /** Optional custom upper bound; the approved default retains all sound positive advantages. */
  maxCp?: number;
  minScorePct?: number; minGames?: number;
  /** Total Explorer lookups for the whole scan (default 400). Hitting it ends the scan with complete=false and the lines found so far. */
  maxLookups?: number;
  /** Lookups per page of a paginated scan (default 40); the caller yields to the event loop / checks cancel between pages. */
  pageLookups?: number;
  limits?: SearchLimits;
  onProgress?(p: { lookups: number; found: number }): void;
  /** Called before every node; throw to abort (the scan state stays consistent and can be reported). */
  guard?(): void;
}
export interface NoveltyResult { sanLine: string[]; uciLine: string[]; evalCp: number; scorePct: number; games: number; playerColor: Color }
export interface NoveltyScanReport { root: { fen: string; sanLine: string[]; label: string }; lines: NoveltyResult[]; lookups: number; complete: boolean; ratings: number[] }
export interface NoveltyPage { lookups: number; found: number; done: boolean }

interface FrontierNode { fen: string; san: string[]; uci: string[]; weight: number }

/**
 * Resumable Novelty Lab scan (FR-OPEN-08, M-7). Best-first over the ECO subtree: the frontier is ordered by how often the
 * line is played (product of move shares), so with a finite lookup budget the busiest lines reach ply `maxPly` (14) first
 * instead of a breadth-first sweep stalling at ply ~5. Work is done in pages (`runPage`), so a caller can run it in the
 * background, report progress, honour a Cancel and let the UI breathe between pages. Opponent nodes expand their 3 most
 * played replies; player nodes expand every qualifying move plus the most played one (max 3).
 */
export class NoveltyScan {
  readonly root: { fen: string; sanLine: string[]; label: string };
  readonly ratings: number[];
  private frontier: FrontierNode[];
  private readonly seen = new Set<string>();
  private readonly lines: NoveltyResult[] = [];
  private lookups = 0;
  private stopped = false;      // budget reached or Explorer unavailable
  private offline = false;
  private readonly maxPly: number; private readonly soundCp: number; private readonly upperCp: number;
  private readonly minScore: number; private readonly minGames: number; private readonly maxLookups: number; private readonly limits: SearchLimits;

  constructor(rootInput: string, private readonly o: NoveltyOptions) {
    this.root = resolveEcoRoot(rootInput);
    this.ratings = ratingBand(o.playerRating, o.bandUp ?? 400);
    this.maxPly = Math.max(o.maxPly ?? 14, plyOf(this.root.fen) + 2);
    this.soundCp = o.soundCp ?? 20;
    this.upperCp = o.maxCp ?? Infinity; // A sound unfamiliar move is useful even when it wins a lasting advantage.
    this.minScore = o.minScorePct ?? 60;
    this.minGames = o.minGames ?? 20;
    this.maxLookups = o.maxLookups ?? 400;
    this.limits = o.limits ?? { depth: 14 };
    this.frontier = [{ fen: this.root.fen, san: [...this.root.sanLine], uci: [], weight: 1 }];
  }

  get done(): boolean { return this.stopped || this.frontier.length === 0; }

  /** Explorer lookups used so far. */
  get lookupCount(): number { return this.lookups; }

  private popBest(): FrontierNode {
    let best = 0;
    for (let i = 1; i < this.frontier.length; i++) if (this.frontier[i]!.weight > this.frontier[best]!.weight) best = i;
    return this.frontier.splice(best, 1)[0]!;
  }

  async runPage(pageLookups = this.o.pageLookups ?? 40): Promise<NoveltyPage> {
    let used = 0;
    while (this.frontier.length && used < pageLookups) {
      if (this.lookups >= this.maxLookups) { this.stopped = true; break; }
      this.o.guard?.();
      const node = this.popBest();
      const key = normFen(node.fen);
      if (this.seen.has(key) || plyOf(node.fen) >= this.maxPly) continue;
      this.seen.add(key);
      let res;
      try {
        res = await this.o.explorer.lookup('lichess', node.fen, { ratings: this.ratings, speeds: ['rapid', 'classical'] });
      } catch (e) { this.seen.delete(key); this.frontier.push(node); throw e; } // keep the node so a resumed scan retries it
      this.lookups++; used++;
      this.o.onProgress?.({ lookups: this.lookups, found: this.lines.length });
      if (!res) { this.stopped = true; this.offline = true; break; } // offline / signed out / rate-limited with no cache: stop cleanly
      await this.expand(node, res.moves);
    }
    if (this.lookups >= this.maxLookups && this.frontier.length) this.stopped = true;
    return { lookups: this.lookups, found: this.lines.length, done: this.done };
  }

  private async expand(node: FrontierNode, raw: Array<{ uci: string; san: string; white: number; draws: number; black: number }>): Promise<void> {
    const mover = sideOf(node.fen);
    const forPlayer = !this.o.playerColor || this.o.playerColor === mover;
    const total = raw.reduce((n, m) => n + m.white + m.draws + m.black, 0) || 1;
    const moves = raw.map((m) => {
      const games = m.white + m.draws + m.black;
      const pts = mover === 'WHITE' ? m.white + m.draws / 2 : m.black + m.draws / 2;
      return { ...m, games, scorePct: games ? (100 * pts) / games : 0 };
    }).filter((m) => m.games >= this.minGames).sort((a, b) => b.games - a.games);
    let expanded = 0;
    for (const m of moves) {
      const pos = positionFromFen(node.fen);
      const mv = uciToMove(pos, m.uci);
      if (!mv || !pos.isLegal(mv)) continue;
      const san = makeSan(pos, mv);
      pos.play(mv);
      const fenAfter = makeFen(pos.toSetup());
      const qualifies = forPlayer && m.scorePct > this.minScore;
      if (qualifies && this.o.analysis) {
        const a = await this.o.analysis.analyse(fenAfter, { ...this.limits, multiPv: 1 });
        const l = a.lines[0];
        if (l) {
          const moverCp = -lineCp(l);
          // Reject unsound lines while keeping unfamiliar moves with a lasting positive advantage.
          if (moverCp >= -this.soundCp && moverCp <= this.upperCp) {
            this.lines.push({ sanLine: [...node.san, san], uciLine: [...node.uci, m.uci], evalCp: moverCp, scorePct: Math.round(m.scorePct), games: m.games, playerColor: mover });
          }
        }
      }
      const wantMore = forPlayer ? qualifies || expanded === 0 : true;
      if (expanded < 3 && wantMore) {
        expanded++;
        this.frontier.push({ fen: fenAfter, san: [...node.san, san], uci: [...node.uci, m.uci], weight: node.weight * (m.games / total) });
      } else if (!forPlayer) break;
    }
  }

  report(): NoveltyScanReport {
    const lines = [...this.lines].sort((a, b) => b.scorePct - a.scorePct || b.games - a.games);
    return { root: this.root, lines, lookups: this.lookups, complete: this.frontier.length === 0 && !this.offline, ratings: this.ratings };
  }
}

/** Runs a whole scan page by page; `yieldFn` lets the caller hand control back between pages (UI, cancel checks). */
export async function noveltyScan(rootInput: string, o: NoveltyOptions & { yieldFn?: () => Promise<void> }): Promise<NoveltyScanReport> {
  const scan = new NoveltyScan(rootInput, o);
  for (;;) {
    const page = await scan.runPage();
    if (page.done) break;
    await o.yieldFn?.();
  }
  return scan.report();
}

/** Side the player keeps a repertoire for at this position (null = none / both). */
export async function repertoireColorAt(db: Db, fen: string): Promise<Color | null> {
  const rows = await db.all<{ color: Color; fen_before: string; fen_after: string }>(
    'SELECT r.color, n.fen_before, n.fen_after FROM repertoire_nodes n JOIN repertoires r ON r.id = n.repertoire_id WHERE r.is_active = 1');
  const k = normFen(fen);
  const colors = new Set(rows.filter((r) => normFen(r.fen_before) === k || normFen(r.fen_after) === k).map((r) => r.color));
  return colors.size === 1 ? [...colors][0]! : null;
}
