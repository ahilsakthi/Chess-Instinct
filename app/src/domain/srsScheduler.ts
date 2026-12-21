// TRAINING workstream — Opening Warfare Lab: repertoire manager, SRS scheduler, Out-of-Book Shock Injection,
// Opening Debrief and per-line retention. BRD FR-OPEN-01/04/06, §3.6, FR-STAT-03.
//
// Storage mapping of FSRS state onto the fixed repertoire_nodes columns (ts-fsrs 6.0.0 legacy `fsrs()` API,
// short-term steps off, fuzz off so results are deterministic):
//   srs_stability     = FSRS stability (NULL while the card is New)
//   srs_ease          = FSRS difficulty (1..10; the column default 2.50 is ignored while the card is New)
//   srs_repetitions   = FSRS reps,  srs_lapses = lapses,  srs_interval_days = scheduled days
//   srs_next_review_at / last_reviewed_at = due / last review.
// Wrong answer (BRD §3.6): FSRS "Again" updates stability/difficulty, then lapses+1, interval forced to 1 day,
// and the card is re-queued in the same session. There is no undo path.
import { DEFAULT_ARSENALS } from '../data/defaultArsenals';
import { winProb } from './complexityIndex';
import { Chess, normalizeMove, type Position } from 'chessops/chess';
import { makeFen, parseFen } from 'chessops/fen';
import { makeSan, parseSan } from 'chessops/san';
import { makeSquare, makeUci, parseUci, squareFile, squareFromCoords, squareRank } from 'chessops/util';
import { isNormal, type Move } from 'chessops/types';
import { parseComment, parsePgn, startingPosition, type Game, type Node as PgnNode, type PgnNodeData } from 'chessops/pgn';
import { createEmptyCard, fsrs, Rating, State, type Card } from 'ts-fsrs';
import { positionKey as canonicalPositionKey } from './drawRules';
import type { Db, IdSource, TimeSource } from '../shared/platform';
import type { AnalysisProvider, ExplorerPort, ExplorerResult } from '../shared/ports';
import type { Color } from '../shared/types';
import {
  ARSENAL_TYPES, addDays, audit, endOfLocalDay, localDate, nextLocalDay, parseJson, readSettings, currentRating,
  type ArsenalType, type Rng,
} from './calibration';

// =================================================================== chess / PGN helpers (shared by training)
export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export function positionFromFen(fen: string): Position {
  return Chess.fromSetup(parseFen(fen).unwrap()).unwrap();
}
export function fenOf(pos: Position): string { return makeFen(pos.toSetup()); }
export function turnColor(pos: Position): Color { return pos.turn === 'white' ? 'WHITE' : 'BLACK'; }

/** Standard UCI (castling as e1g1, not chessops' internal king-takes-rook e1h1). */
export function stdUci(pos: Position, move: Move): string {
  if (isNormal(move)) {
    const piece = pos.board.get(move.from);
    const target = pos.board.get(move.to);
    if (piece?.role === 'king' && target?.role === 'rook' && target.color === piece.color) {
      const file = squareFile(move.to) > squareFile(move.from) ? 6 : 2;
      return makeSquare(move.from) + makeSquare(squareFromCoords(file, squareRank(move.from))!);
    }
  }
  return makeUci(move);
}

/** Plays a UCI move on `pos` (mutates). Returns SAN + normalised UCI, or null if illegal. */
export function playUci(pos: Position, uci: string): { san: string; uci: string } | null {
  const parsed = parseUci(uci);
  if (!parsed) return null;
  const move = normalizeMove(pos, parsed);
  if (!pos.isLegal(move)) return null;
  const san = makeSan(pos, move);
  const std = stdUci(pos, move);
  pos.play(move);
  return { san, uci: std };
}

export function sanToUci(fen: string, san: string): string | null {
  const pos = positionFromFen(fen);
  const mv = parseSan(pos, san);
  return mv ? stdUci(pos, mv) : null;
}

/** 1-based ply index of the move about to be played in `pos` (ply 1 = White's first move). */
export function plyOf(pos: Position): number { return (pos.fullmoves - 1) * 2 + (pos.turn === 'white' ? 1 : 2); }
/** Full-move number of a 1-based ply. */
export function moveNumberOfPly(ply: number): number { return Math.ceil(ply / 2); }

export interface PgnPly {
  ply: number; san: string; uci: string; color: Color; fenBefore: string; fenAfter: string;
  /** Remaining clock in seconds from a [%clk] comment, when present. */
  clockSec?: number;
}

export function parsePgnGames(text: string): Game<PgnNodeData>[] { return parsePgn(text); }

/** Mainline plies of a parsed game (stops at the first illegal/unparseable SAN). */
export function mainlinePlies(game: Game<PgnNodeData>): PgnPly[] {
  const start = startingPosition(game.headers);
  if (start.isErr) return [];
  const pos = start.value;
  const out: PgnPly[] = [];
  for (const data of game.moves.mainline()) {
    const mv = parseSan(pos, data.san);
    if (!mv) break;
    const fenBefore = fenOf(pos);
    const color = turnColor(pos);
    const ply = plyOf(pos);
    const san = makeSan(pos, mv);
    const uci = stdUci(pos, mv);
    pos.play(mv);
    let clockSec: number | undefined;
    for (const c of data.comments ?? []) {
      const parsed = parseComment(c);
      if (parsed.clock !== undefined) clockSec = parsed.clock;
    }
    out.push({ ply, san, uci, color, fenBefore, fenAfter: fenOf(pos), ...(clockSec !== undefined ? { clockSec } : {}) });
  }
  return out;
}

/** Lichess win-probability model, BRD §3.1 — single source: domain/complexityIndex.ts (re-exported). */
export { winProb } from './complexityIndex';

// =================================================================== repertoire CRUD
export type Coverage = 'WHITE_ALL' | 'BLACK_VS_E4' | 'BLACK_VS_D4_C4_NF3';

export interface RepertoireRow {
  id: string; name: string; color: Color; coverage: Coverage; arsenal_type: ArsenalType; version: number;
  retention_pct: number | null; description: string | null; is_active: number; created_at: string; updated_at: string;
}

export interface RepertoireNodeRow {
  id: string; repertoire_id: string; parent_id: string | null; fen_before: string; fen_after: string; uci: string; san: string;
  ply: number; eco_code: string | null; is_player_move: number; concept_briefing: string; notes: string | null;
  trap_alerts: string;
  srs_ease: number; srs_stability: number | null; srs_interval_days: number; srs_repetitions: number; srs_lapses: number;
  srs_next_review_at: string; last_reviewed_at: string | null;
}

export async function createRepertoire(db: Db, ids: IdSource, time: TimeSource, input: {
  name: string; color: Color; coverage: Coverage; arsenalType: ArsenalType; description?: string;
}): Promise<string> {
  const id = ids.newId();
  const now = time.nowIso();
  await db.run(
    `INSERT INTO repertoires (id, name, color, coverage, arsenal_type, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.name, input.color, input.coverage, input.arsenalType, input.description ?? null, now, now],
  );
  return id;
}

export async function listRepertoires(db: Db, opts: { activeOnly?: boolean } = {}): Promise<RepertoireRow[]> {
  return db.all<RepertoireRow>(`SELECT * FROM repertoires ${opts.activeOnly ? 'WHERE is_active = 1' : ''} ORDER BY color, arsenal_type, name`);
}

export async function getRepertoire(db: Db, id: string): Promise<RepertoireRow | undefined> {
  return db.get<RepertoireRow>('SELECT * FROM repertoires WHERE id = ?', [id]);
}

export async function setRepertoireActive(db: Db, time: TimeSource, id: string, active: boolean): Promise<void> {
  await db.run('UPDATE repertoires SET is_active = ?, updated_at = ? WHERE id = ?', [active ? 1 : 0, time.nowIso(), id]);
}

export async function getRepertoireNodes(db: Db, repertoireId: string): Promise<RepertoireNodeRow[]> {
  return db.all<RepertoireNodeRow>('SELECT * FROM repertoire_nodes WHERE repertoire_id = ? ORDER BY ply, id', [repertoireId]);
}

export async function getNode(db: Db, nodeId: string): Promise<RepertoireNodeRow | undefined> {
  return db.get<RepertoireNodeRow>('SELECT * FROM repertoire_nodes WHERE id = ?', [nodeId]);
}

/** Return the verified board at a completed line, including a known final opponent reply. */
export async function bridgeTailForCard(db: Db, nodeId: string, selectedLeaves?: readonly string[]): Promise<string | undefined> {
  const selected = selectedLeaves ? JSON.stringify(selectedLeaves) : null;
  const tails = await db.all<{ fen_after: string }>(`
    SELECT leaf.fen_after FROM repertoire_nodes card
    JOIN repertoire_nodes leaf ON leaf.repertoire_id = card.repertoire_id
      AND (leaf.id = card.id OR (leaf.parent_id = card.id AND leaf.is_player_move = 0))
    WHERE card.id = ? AND card.is_player_move = 1
      AND NOT EXISTS (SELECT 1 FROM repertoire_nodes continuation WHERE continuation.parent_id = leaf.id)
      AND ((? IS NOT NULL AND leaf.id IN (SELECT value FROM json_each(?)))
        OR (? IS NULL AND (SELECT COUNT(*) FROM repertoire_nodes reply WHERE reply.parent_id = card.id) <= 1))
    LIMIT 2`, [nodeId, selected, selected, selected]);
  if (tails.length !== 1) return undefined;
  const fen = tails[0]!.fen_after;
  return positionFromFen(fen).isEnd() ? undefined : fen;
}

/** Inserts one node (or returns the existing one with the same parent+move). */
export async function upsertNode(db: Db, ids: IdSource, time: TimeSource, input: {
  repertoireId: string; parentId: string | null; fenBefore: string; uci: string; playerColor: Color; ecoCode?: string | null; notes?: string | null;
}): Promise<{ id: string; created: boolean }> {
  const existing = await db.get<{ id: string }>(
    'SELECT id FROM repertoire_nodes WHERE repertoire_id = ? AND COALESCE(parent_id, \'\') = COALESCE(?, \'\') AND uci = ?',
    [input.repertoireId, input.parentId, input.uci],
  );
  if (existing) return { id: existing.id, created: false };
  const pos = positionFromFen(input.fenBefore);
  const mover = turnColor(pos);
  const ply = plyOf(pos);
  const played = playUci(pos, input.uci);
  if (!played) throw new Error(`Illegal repertoire move ${input.uci} in ${input.fenBefore}`);
  const id = ids.newId();
  await db.run(
    `INSERT INTO repertoire_nodes (id, repertoire_id, parent_id, fen_before, fen_after, uci, san, ply, eco_code, is_player_move, notes, srs_next_review_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.repertoireId, input.parentId, input.fenBefore, fenOf(pos), played.uci, played.san, ply, input.ecoCode ?? null,
      mover === input.playerColor ? 1 : 0, input.notes ?? null, time.nowIso()],
  );
  return { id, created: true };
}

/** A new move order is an alias of an already learned board. Copy its progress without adding recall evidence. */
export async function inheritRepertoireProgress(db: Db, repertoireId: string, createdIds: ReadonlySet<string>): Promise<void> {
  const nodes = await getRepertoireNodes(db, repertoireId);
  const groups = new Map<string, RepertoireNodeRow[]>();
  for (const node of nodes) {
    if (!node.is_player_move) continue;
    const key = canonicalPositionKey(node.fen_before);
    const group = groups.get(key) ?? [];
    group.push(node);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const aliases = group.filter((node) => createdIds.has(node.id));
    if (!aliases.length) continue;
    const learned = group.filter((node) => node.last_reviewed_at !== null)
      .sort((a, b) => b.last_reviewed_at!.localeCompare(a.last_reviewed_at!) || b.srs_repetitions - a.srs_repetitions)[0];
    if (!learned) continue;
    await db.run(`UPDATE repertoire_nodes SET srs_ease=?,srs_stability=?,srs_interval_days=?,srs_repetitions=?,srs_lapses=?,srs_next_review_at=?,last_reviewed_at=?
      WHERE id IN(SELECT value FROM json_each(?))`, [learned.srs_ease, learned.srs_stability, learned.srs_interval_days, learned.srs_repetitions,
      learned.srs_lapses, learned.srs_next_review_at, learned.last_reviewed_at, JSON.stringify(aliases.map((node) => node.id))]);
  }
}

// chessops intentionally skips unknown text. Manual imports must account for every token
// before accepting the parsed tree, including move text inside variations.
function countManualMoves(text: string): number {
  const metadata = /\s+|^%[^\n]*|;[^\n]*|\{[^}]*\}|\[[A-Za-z0-9][A-Za-z0-9_+#=:-]*\s+"(?:[^"\\]|\\["\\])*"\]|\$\d{1,4}|[?!]{1,2}|\*|1[-–—]0|0[-–—]1|1\/2[-–—]1\/2|\d+\.{1,3}|\.{3}/my;
  const move = /(?:[NBKRQ]?[a-h]?[1-8]?[-x]?[a-h][1-8](?:=?[nbrqkNBRQK])?|[pnbrqkPNBRQK]?@[a-h][1-8]|[O0o][-–—][O0o](?:[-–—][O0o])?)[+#]?|--|Z0|0000|@@@@/y;
  let moves = 0, depth = 0;
  for (let i = 0; i < text.length;) {
    metadata.lastIndex = move.lastIndex = i;
    if (metadata.test(text)) { i = metadata.lastIndex; continue; }
    if (text[i] === '(') { depth++; i++; continue; }
    if (text[i] === ')' && depth) { depth--; i++; continue; }
    if (!move.test(text)) throw new Error('Invalid PGN move or notation. Check the pasted text. Nothing was added.');
    moves++;
    i = move.lastIndex;
  }
  if (depth) throw new Error('Invalid PGN variation. Check the parentheses. Nothing was added.');
  return moves;
}

export interface ImportResult { games: number; nodesAdded: number; nodesExisting: number; skippedMoves: number; version: number }

/**
 * Imports every game and variation of `pgn` into the repertoire tree. Player moves are those made by
 * `playerColor` (default: the repertoire's colour). Root/child uniqueness is enforced by the DB unique index
 * idx_rep_nodes_unique; existing nodes keep their SRS state. The repertoire version is bumped when nodes are added.
 */
export async function importRepertoirePgn(db: Db, ids: IdSource, time: TimeSource, repertoireId: string, pgn: string, playerColor?: Color, strict = false): Promise<ImportResult> {
  const rep = await getRepertoire(db, repertoireId);
  if (!rep) throw new Error(`Unknown repertoire ${repertoireId}`);
  const color = playerColor ?? rep.color;
  const expectedMoves = strict ? countManualMoves(pgn) : undefined;
  const games = parsePgnGames(pgn);
  const res: ImportResult = { games: games.length, nodesAdded: 0, nodesExisting: 0, skippedMoves: 0, version: rep.version };
  const createdIds=new Set<string>();
  await db.transaction(async (tx) => {
    await walkRepertoireGames(games, repertoireId, color, res, input => upsertNode(tx, ids, time, input), createdIds);
    // Manual entry must roll back legal prefixes too, so the player can correct and retry the full line.
    if (strict && res.skippedMoves) throw new Error('Illegal move or starting position. Check the PGN and try again. Nothing was added.');
    if (expectedMoves !== undefined && expectedMoves !== res.nodesAdded + res.nodesExisting) {
      throw new Error('Invalid PGN. Some moves could not be read. Nothing was added.');
    }
    if (res.nodesAdded > 0) {
      // Scan once per import, rather than once for each inserted node in a large PGN.
      await inheritRepertoireProgress(tx, repertoireId, createdIds);
      await tx.run('UPDATE repertoires SET version = version + 1, updated_at = ? WHERE id = ?', [time.nowIso(), repertoireId]);
      res.version = rep.version + 1;
    }
  });
  return res;
}

async function walkRepertoireGames(
  games: ReturnType<typeof parsePgnGames>, repertoireId: string, color: Color,
  res: Pick<ImportResult, 'nodesAdded' | 'nodesExisting' | 'skippedMoves'>,
  add: (input: Parameters<typeof upsertNode>[3]) => ReturnType<typeof upsertNode>, createdIds?: Set<string>,
): Promise<void> {
  for (const game of games) {
    const start = startingPosition(game.headers);
    if (start.isErr) { res.skippedMoves++; continue; }
    const eco = game.headers.get('ECO') ?? null;
    const walk = async (node: PgnNode<PgnNodeData>, pos: Position, parentId: string | null): Promise<void> => {
      for (const child of node.children) {
        const p = pos.clone();
        const mv = parseSan(p, child.data.san);
        if (!mv) { res.skippedMoves++; continue; }
        const uci = stdUci(p, mv);
        const notes = (child.data.comments ?? []).map((c) => parseComment(c).text.trim()).filter(Boolean).join(' ') || null;
        const r = await add({ repertoireId, parentId, fenBefore: fenOf(p), uci, playerColor: color, ecoCode: eco, notes });
        if (r.created) {res.nodesAdded++;createdIds?.add(r.id);} else res.nodesExisting++;
        p.play(mv);
        await walk(child, p, r.id);
      }
    };
    await walk(game.moves, start.value, null);
  }
}

// A newly created set has no learned progress or stored aliases. Deduplicate
// parent/move pairs in traversal order before crossing the native bridge.
async function seedNewArsenal(tx: Db, ids: IdSource, time: TimeSource, d: typeof DEFAULT_ARSENALS[number]) {
  const id = await createRepertoire(tx, ids, time, d);
  const index = new Map<string, string>();
  const rows: unknown[][] = [];
  const result = { nodesAdded: 0, nodesExisting: 0, skippedMoves: 0 };
  await walkRepertoireGames(parsePgnGames(d.pgn), id, d.color, result, async input => {
    const key = JSON.stringify([input.parentId, input.uci]);
    const found = index.get(key);
    if (found) return { id: found, created: false };
    const pos = positionFromFen(input.fenBefore);
    const player = turnColor(pos) === input.playerColor;
    const ply = plyOf(pos);
    const played = playUci(pos, input.uci);
    if (!played) throw new Error('Illegal starter move');
    const node = ids.newId();
    index.set(key, node);
    rows.push([node, id, input.parentId, input.fenBefore, fenOf(pos), played.uci, played.san, ply,
      input.ecoCode ?? null, player ? 1 : 0, input.notes ?? null, time.nowIso()]);
    return { id: node, created: true };
  });
  // 12 parameters per row, below the 900-parameter compatibility budget.
  for (let i = 0; i < rows.length; i += 75) {
    const page = rows.slice(i, i + 75);
    await tx.run('INSERT INTO repertoire_nodes (id, repertoire_id, parent_id, fen_before, fen_after, uci, san, ply, eco_code, is_player_move, notes, srs_next_review_at) VALUES ' +
      page.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?)').join(','), page.flat());
  }
  if (rows.length) await tx.run('UPDATE repertoires SET version = version + 1, updated_at = ? WHERE id = ?', [time.nowIso(), id]);
  return result;
}

export interface DefaultArsenalReport { created: number; lines: number; skippedMoves: number }

/**
 * FR-OPEN-01: gives a new install its eight opening sets (four White, four Black) with real lines, so the Openings screen
 * is usable without the player first creating a set. Idempotent: a set that already exists for that colour and arsenal
 * type is left exactly as it is, so this also runs safely on every start-up and after a restore without touching the
 * player's own lines, versions or review history.
 */
export async function ensureDefaultArsenals(db: Db, ids: IdSource, time: TimeSource): Promise<DefaultArsenalReport> {
  const report: DefaultArsenalReport = { created: 0, lines: 0, skippedMoves: 0 };
  const existing = await listRepertoires(db);
  for (const d of DEFAULT_ARSENALS) {
    if (existing.some((r) => r.arsenal_type === d.arsenalType && r.color === d.color)) continue;
    const imported = await db.transaction(tx => seedNewArsenal(tx, ids, time, d));
    report.created++;
    report.lines += imported.nodesAdded;
    report.skippedMoves += imported.skippedMoves;
  }
  return report;
}

export async function updateBriefing(db: Db, nodeId: string, briefing: Record<string, unknown>): Promise<void> {
  await db.run('UPDATE repertoire_nodes SET concept_briefing = ? WHERE id = ?', [JSON.stringify(briefing), nodeId]);
}

// =================================================================== FSRS
const scheduler = fsrs({ enable_short_term: false, enable_fuzz: false });

export interface SrsFields {
  srs_ease: number; srs_stability: number | null; srs_interval_days: number; srs_repetitions: number; srs_lapses: number;
  srs_next_review_at: string; last_reviewed_at: string | null;
}

export function toFsrsCard(f: SrsFields, now: Date): Card {
  if (f.srs_stability == null || f.srs_repetitions === 0) return createEmptyCard(now);
  return {
    due: new Date(f.srs_next_review_at), stability: f.srs_stability, difficulty: f.srs_ease, scheduled_days: f.srs_interval_days,
    learning_steps: 0, reps: f.srs_repetitions, lapses: f.srs_lapses, state: State.Review,
    ...(f.last_reviewed_at ? { last_review: new Date(f.last_reviewed_at) } : {}),
  };
}

/** Pure: next SRS state after a first-try review. Correct = FSRS Good; wrong = Again + lapses+1 + 1-day interval. */
export function scheduleReview(f: SrsFields, correct: boolean, nowIso: string): SrsFields {
  const now = new Date(nowIso);
  const card = toFsrsCard(f, now);
  const next = scheduler.next(card, now, correct ? Rating.Good : Rating.Again).card;
  if (correct) {
    return {
      srs_ease: next.difficulty, srs_stability: next.stability, srs_interval_days: next.scheduled_days, srs_repetitions: next.reps,
      srs_lapses: f.srs_lapses, srs_next_review_at: next.due.toISOString(), last_reviewed_at: nowIso,
    };
  }
  return {
    srs_ease: next.difficulty, srs_stability: next.stability, srs_interval_days: 1, srs_repetitions: next.reps,
    srs_lapses: f.srs_lapses + 1, srs_next_review_at: addDays(nowIso, 1), last_reviewed_at: nowIso,
  };
}

export interface ReviewOutcome {
  nodeId: string; correct: boolean; firstTry: boolean; playedUci: string; playedSan: string | null;
  expectedUci: string; expectedSan: string; intervalBefore: number; intervalAfter: number; nextReviewAt: string;
  /** Deterministic template explanation for wrong answers (no engine needed). */
  explanation: string | null;
}

function briefingExplanation(node: RepertoireNodeRow, playedSan: string | null): string {
  const b = parseJson<Record<string, unknown>>(node.concept_briefing, {});
  const parts = [`Book move: ${node.san}.`, playedSan ? `You played ${playedSan}.` : 'Your move was not legal here.'];
  const list = (k: string, label: string) => {
    const v = b[k];
    if (Array.isArray(v) && v.length) parts.push(`${label}: ${v.map(String).join(', ')}.`);
  };
  list('pawn_breaks', 'Key pawn breaks');
  list('ideal_piece_squares', 'Ideal piece squares');
  list('opponent_threats', 'Opponent threats');
  if (typeof b.king_safety === 'string' && b.king_safety) parts.push(`King safety: ${b.king_safety}.`);
  return parts.join(' ');
}

/**
 * Grades one player-move card and persists it (srs_review_log + node). Accepted answers: the node's move or a
 * sibling player move from the same parent (alternative repertoire move). `firstTry=false` (re-queued attempt)
 * is logged but does not reschedule: the 1-day interval from the miss stands.
 */
export async function reviewNode(db: Db, ids: IdSource, time: TimeSource, nodeId: string, playedUci: string, firstTry = true): Promise<ReviewOutcome> {
  const node = await getNode(db, nodeId);
  if (!node) throw new Error(`Unknown node ${nodeId}`);
  if (!node.is_player_move) throw new Error('Only player-move nodes are SRS cards');
  const pos = positionFromFen(node.fen_before);
  const played = playUci(pos, playedUci);
  const peers = await db.all<RepertoireNodeRow>(
    'SELECT * FROM repertoire_nodes WHERE repertoire_id = ? AND is_player_move = 1', [node.repertoire_id]);
  const key = canonicalPositionKey(node.fen_before);
  const siblings = peers.filter((p) => canonicalPositionKey(p.fen_before) === key);
  const aliasIds = JSON.stringify(siblings.map((p) => p.id));
  const accepted = new Set([node.uci, ...siblings.map((s) => s.uci)]);
  const correct = !!played && accepted.has(played.uci);
  const now = time.nowIso();
  // Learning an unseen move is instruction, not a failed memory test. Only later exposures enter recall telemetry.
  if (node.srs_repetitions === 0 && node.last_reviewed_at == null) {
    const due = nextLocalDay(now);
    if (correct) await db.transaction(async (tx) => {
      await tx.run('UPDATE repertoire_nodes SET last_reviewed_at = ?, srs_next_review_at = ? WHERE id IN(SELECT value FROM json_each(?))', [now, due, aliasIds]);
      await audit(tx, ids, time, 'OPENING_LEARNED', { nodeId, date: localDate(now) });
    });
    return { nodeId, correct, firstTry: false, playedUci: played?.uci ?? playedUci, playedSan: played?.san ?? null,
      expectedUci: node.uci, expectedSan: node.san, intervalBefore: node.srs_interval_days, intervalAfter: node.srs_interval_days,
      nextReviewAt: correct ? due : node.srs_next_review_at, explanation: correct ? 'You have learned this move. We will check it again another day.' : briefingExplanation(node, played?.san ?? null) };
  }
  const next = firstTry ? scheduleReview(node, correct, now) : { ...node, last_reviewed_at: now };
  await db.transaction(async (tx) => {
    await tx.run(
      `UPDATE repertoire_nodes SET srs_ease = ?, srs_stability = ?, srs_interval_days = ?, srs_repetitions = ?, srs_lapses = ?,
         srs_next_review_at = ?, last_reviewed_at = ? WHERE id IN(SELECT value FROM json_each(?))`,
      [next.srs_ease, next.srs_stability, next.srs_interval_days, next.srs_repetitions, next.srs_lapses, next.srs_next_review_at, next.last_reviewed_at, aliasIds]);
    await tx.run(
      `INSERT INTO srs_review_log (id, repertoire_node_id, reviewed_at, played_uci, is_correct, was_first_try, interval_before_days, interval_after_days, next_review_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [ids.newId(), nodeId, now, played?.uci ?? playedUci, correct ? 1 : 0, firstTry ? 1 : 0, node.srs_interval_days, next.srs_interval_days, next.srs_next_review_at]);
  });
  return {
    nodeId, correct, firstTry, playedUci: played?.uci ?? playedUci, playedSan: played?.san ?? null, expectedUci: node.uci, expectedSan: node.san,
    intervalBefore: node.srs_interval_days, intervalAfter: next.srs_interval_days, nextReviewAt: next.srs_next_review_at,
    explanation: correct ? null : briefingExplanation(node, played?.san ?? null),
  };
}

// =================================================================== weighted interleave (pure)
/**
 * Smooth weighted round-robin across arsenal queues: over any window the share of picks per non-empty queue
 * tracks its weight (exact for integer-proportioned windows, e.g. 8/5/4/3 of every 20 at .40/.25/.20/.15).
 * Weights are renormalised over non-empty queues; an exhausted queue drops out.
 */
export function interleaveByWeights<T>(queues: Partial<Record<ArsenalType, T[]>>, weights: Record<ArsenalType, number>, limit = Number.POSITIVE_INFINITY): T[] {
  const idx: Record<string, number> = {};
  const credit: Record<string, number> = {};
  const w: Record<string, number> = {};
  for (const t of ARSENAL_TYPES) { idx[t] = 0; credit[t] = 0; w[t] = Math.max(0, Math.round((weights[t] ?? 0) * 1000)); }
  const out: T[] = [];
  while (out.length < limit) {
    const active = ARSENAL_TYPES.filter((t) => (queues[t]?.length ?? 0) > idx[t]!);
    if (!active.length) break;
    let total = active.reduce((a, t) => a + w[t]!, 0);
    const eff = (t: ArsenalType) => (total === 0 ? 1 : w[t]!);
    if (total === 0) total = active.length;
    let best: ArsenalType = active[0]!;
    for (const t of active) {
      credit[t]! += eff(t);
      if (credit[t]! > credit[best]!) best = t;
    }
    credit[best]! -= total;
    out.push(queues[best]![idx[best]!]!);
    idx[best]!++;
  }
  return out;
}

// =================================================================== sessions & shocks
export interface SrsCardItem {
  kind: 'CARD'; nodeId: string; repertoireId: string; arsenalType: ArsenalType; fen: string; ply: number; dueAt: string;
  isNew: boolean; requeued: boolean;
}
export interface SrsShockItem {
  kind: 'SHOCK'; anchorNodeId: string; repertoireId: string; arsenalType: ArsenalType;
  /** Position where the opponent was expected to play the book move. */
  fenBeforeShock: string; injectedUci: string; injectedSan: string;
  /** Position the player must now answer. */
  fenAfterShock: string; popularityPct: number; source: 'LIVE_EXPLORER' | 'CACHED_EXPLORER'; evalCp: number | null;
}
export type SessionItem = SrsCardItem | SrsShockItem;

export const SHOCK_MIN_MOVE = 6;
export const SHOCK_MAX_MOVE = 14;
export const SHOCK_MIN_POPULARITY_PCT = 3;
export const SHOCK_MAX_ABS_EVAL_CP = 80;
export const DEFAULT_SESSION_LIMIT = 30; // PROPOSED cards per session
/** Lichess explorer rating buckets. */
export const EXPLORER_BANDS = [0, 1000, 1200, 1400, 1600, 1800, 2000, 2200, 2500] as const;

/** Band nearest the calibrated level (floor bucket) and one band above (BRD §3.6, PROPOSED per D-01). */
export function explorerBands(rating: number): number[] {
  let i = 0;
  for (let k = 0; k < EXPLORER_BANDS.length; k++) if (rating >= EXPLORER_BANDS[k]!) i = k;
  const out = [EXPLORER_BANDS[i]!];
  if (i + 1 < EXPLORER_BANDS.length) out.push(EXPLORER_BANDS[i + 1]!);
  return out;
}

/**
 * Last-resort cached explorer row for a FEN when ExplorerPort returns null. The cache_key format is owned by the
 * LICHESS workstream ("db + fen + ratings + speeds"); we match rows of db 'lichess' whose key contains the FEN,
 * newest first, ignoring expiry (an expired sideline is still better than none for a drill).
 */
export async function cachedExplorerLookup(db: Db, fen: string): Promise<ExplorerResult | null> {
  const row = await db.get<{ response_json: string }>(
    "SELECT response_json FROM explorer_cache WHERE db = 'lichess' AND instr(cache_key, ?) > 0 ORDER BY fetched_at DESC LIMIT 1", [fen.trim().split(/\s+/).slice(0, 4).join(' ')]);
  if (!row) return null;
  const r = parseJson<Partial<ExplorerResult> | null>(row.response_json, null);
  if (!r || !Array.isArray(r.moves)) return null;
  return { moves: r.moves, white: r.white ?? 0, draws: r.draws ?? 0, black: r.black ?? 0, fromCache: true };
}

export interface ShockDeps { explorer?: ExplorerPort | null; analysis?: AnalysisProvider | null; rating?: number }

/**
 * Finds a shock sideline at `fenBeforeShock` (opponent to move): most popular explorer move not in the
 * repertoire at that position, popularity >= 3%, with a verified |eval| <= 80 cp. Cached frequencies
 * work offline when the on-device engine is available. Skip the exercise when evaluation is unavailable.
 */
export async function findShockSideline(db: Db, repertoireId: string, fenBeforeShock: string, deps: ShockDeps):
  Promise<Omit<SrsShockItem, 'kind' | 'anchorNodeId' | 'repertoireId' | 'arsenalType' | 'fenBeforeShock'> | null> {
  const analysis = deps.analysis;
  if (!analysis) return null;
  let res: ExplorerResult | null = null;
  let source: SrsShockItem['source'] = 'LIVE_EXPLORER';
  if (deps.explorer) {
    try {
      res = await deps.explorer.lookup('lichess', fenBeforeShock, { ratings: explorerBands(deps.rating ?? 1608), speeds: ['rapid', 'classical'] });
    } catch { res = null; }
    if (res?.fromCache) source = 'CACHED_EXPLORER';
  }
  if (!res) {
    res = await cachedExplorerLookup(db, fenBeforeShock);
    source = 'CACHED_EXPLORER';
  }
  if (!res || !res.moves.length) return null;
  const book = new Set((await db.all<{ uci: string }>('SELECT uci FROM repertoire_nodes WHERE repertoire_id = ? AND fen_before = ?', [repertoireId, fenBeforeShock])).map((r) => r.uci));
  const totalGames = (res.white + res.draws + res.black) || res.moves.reduce((a, m) => a + m.white + m.draws + m.black, 0);
  if (totalGames <= 0) return null;
  const candidates = res.moves
    .map((m) => ({ m, pct: (100 * (m.white + m.draws + m.black)) / totalGames }))
    .filter((c) => c.pct >= SHOCK_MIN_POPULARITY_PCT)
    .sort((a, b) => b.pct - a.pct);
  for (const c of candidates) {
    const pos = positionFromFen(fenBeforeShock);
    const played = playUci(pos, c.m.uci);
    if (!played || book.has(played.uci)) continue;
    const fenAfterShock = fenOf(pos);
    try {
      const { lines } = await analysis.analyse(fenAfterShock, { depth: 12 });
      const line = lines[0];
      if (!line || line.mate !== null || line.cp === null || !Number.isFinite(line.cp) || Math.abs(line.cp) > SHOCK_MAX_ABS_EVAL_CP) continue;
      return { injectedUci: played.uci, injectedSan: played.san, fenAfterShock, popularityPct: Math.round(c.pct * 10) / 10, source, evalCp: line.cp };
    } catch { return null; }
  }
  return null;
}

export interface BuildSessionOptions extends ShockDeps { limit?: number; rng?: Rng; nowIso?: string; repertoireId?: string; lineIds?: string[] }

function repertoirePath(leaf: RepertoireNodeRow, nodesById: Map<string, RepertoireNodeRow>): RepertoireNodeRow[] {
  const path: RepertoireNodeRow[] = [];
  for (let node: RepertoireNodeRow | undefined = leaf; node; node = node.parent_id ? nodesById.get(node.parent_id) : undefined) path.push(node);
  return path.reverse();
}

/**
 * Due player-move cards across ALL active arsenals, interleaved by settings.arsenal_weights. For each card whose
 * preceding opponent move is in moves 6-14, with probability settings.shock_injection_rate a SHOCK item is
 * inserted before the card (the card itself is still drilled afterwards).
 *
 * `repertoireId` scopes the session to one opening set (the set a player tapped on Train > Openings); without it the
 * session is the mixed one across every active set. Explicit line practice follows the selected paths in order,
 * including positions that are not yet due. The daily limit on unfamiliar moves still applies.
 */
export async function buildSessionItems(db: Db, time: TimeSource, opts: BuildSessionOptions = {}): Promise<SessionItem[]> {
  type Candidate = RepertoireNodeRow & { arsenal_type: ArsenalType };
  const settings = await readSettings(db);
  const now = opts.nowIso ?? time.nowIso();
  const rng = opts.rng ?? Math.random;
  const onlySet = opts.repertoireId ? ' AND r.id = ?' : '';
  const onlyDue = opts.lineIds ? '' : ' AND n.srs_next_review_at <= ?';
  const params = [...(opts.lineIds ? [] : [endOfLocalDay(now)]), ...(opts.repertoireId ? [opts.repertoireId] : [])];
  const rows = await db.all<Candidate>(
    `SELECT n.*, r.arsenal_type FROM repertoire_nodes n JOIN repertoires r ON r.id = n.repertoire_id
     WHERE r.is_active = 1 AND n.is_player_move = 1${onlyDue}${onlySet}
     ORDER BY n.srs_next_review_at, n.ply, n.id`, params);
  const queues: Partial<Record<ArsenalType, Candidate[]>> = {};
  const learnedToday = Number((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'OPENING_LEARNED' AND json_extract(detail, '$.date') = ?", [localDate(now)]))?.n ?? 0);
  let newRemaining = Math.max(0, 10 - learnedToday);
  const allNodes = await db.all<RepertoireNodeRow>('SELECT * FROM repertoire_nodes');
  const nodesById = new Map(allNodes.map((n) => [n.id, n]));
  let ordered: Candidate[];
  if (opts.lineIds) {
    const parents = new Set(allNodes.map((node) => node.parent_id));
    const eligible = new Map(rows.map((node) => [node.id, node]));
    ordered = opts.lineIds.flatMap((id) => {
      const leaf = nodesById.get(id);
      if (!leaf || parents.has(id) || (opts.repertoireId && leaf.repertoire_id !== opts.repertoireId)) return [];
      return repertoirePath(leaf, nodesById).flatMap((node) => eligible.get(node.id) ?? []);
    });
  } else {
    for (const r of rows) {
      const unseen = r.srs_repetitions === 0 && r.last_reviewed_at == null;
      if (unseen) {
        const ancestors = repertoirePath(r, nodesById).slice(0, -1);
        if (ancestors.some((parent) => parent.is_player_move && parent.srs_repetitions === 0 && parent.last_reviewed_at == null)) continue;
      }
      (queues[r.arsenal_type] ??= []).push(r);
    }
    ordered = interleaveByWeights(queues, settings.arsenal_weights);
  }
  const seenPositions = new Set<string>();
  const picked = ordered
    .filter((n) => {
      const key = `${n.repertoire_id}|${canonicalPositionKey(n.fen_before)}`;
      if (seenPositions.has(key)) return false;
      seenPositions.add(key);
      if (n.srs_repetitions !== 0 || n.last_reviewed_at != null) return true;
      if (newRemaining <= 0) return false;
      newRemaining--; return true;
    }).slice(0, opts.limit ?? DEFAULT_SESSION_LIMIT);
  const rating = opts.rating ?? (await currentRating(db));
  const items: SessionItem[] = [];
  for (const n of picked) {
    const card: SrsCardItem = {
      kind: 'CARD', nodeId: n.id, repertoireId: n.repertoire_id, arsenalType: n.arsenal_type, fen: n.fen_before, ply: n.ply,
      dueAt: n.srs_next_review_at, isNew: n.srs_repetitions === 0 && n.last_reviewed_at == null, requeued: false,
    };
    if (!opts.lineIds && n.parent_id && settings.shock_injection_rate > 0) {
      const parent = await getNode(db, n.parent_id);
      const mv = parent ? moveNumberOfPly(parent.ply) : 0;
      if (parent && !parent.is_player_move && mv >= SHOCK_MIN_MOVE && mv <= SHOCK_MAX_MOVE && rng() < settings.shock_injection_rate) {
        const s = await findShockSideline(db, n.repertoire_id, parent.fen_before, { ...opts, rating });
        if (s) items.push({ kind: 'SHOCK', anchorNodeId: n.id, repertoireId: n.repertoire_id, arsenalType: n.arsenal_type, fenBeforeShock: parent.fen_before, ...s });
      }
    }
    items.push(card);
  }
  return items;
}

export interface ShockOutcome { shockDrillId: string; playerReplyUci: string; playerReplySan: string; winProbDrop: number | null }

function cpOf(line: { cp: number | null; mate: number | null } | undefined): number | null {
  if (!line) return null;
  if (line.mate !== null) return line.mate > 0 ? 1000 : -1000;
  return line.cp;
}

/** Grades the player's reply to a shock by ΔW (needs an AnalysisProvider; else null) and logs shock_drills. */
export async function submitShockReply(db: Db, ids: IdSource, time: TimeSource, shock: SrsShockItem, playerReplyUci: string, analysis?: AnalysisProvider | null): Promise<ShockOutcome> {
  const pos = positionFromFen(shock.fenAfterShock);
  const played = playUci(pos, playerReplyUci);
  if (!played) throw new Error(`Illegal reply ${playerReplyUci}`);
  let dW: number | null = null;
  if (analysis) {
    try {
      const before = cpOf((await analysis.analyse(shock.fenAfterShock, { depth: 14 })).lines[0]);
      const afterOpp = cpOf((await analysis.analyse(fenOf(pos), { depth: 14 })).lines[0]);
      if (before !== null && afterOpp !== null) dW = Math.round(Math.max(0, winProb(before) - winProb(-afterOpp)) * 100) / 100;
    } catch { dW = null; }
  }
  const id = ids.newId();
  await db.run(
    `INSERT INTO shock_drills (id, repertoire_node_id, injected_uci, source, explorer_popularity_pct, player_reply_uci, win_prob_drop, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, shock.anchorNodeId, shock.injectedUci, shock.source, shock.popularityPct, played.uci, dW, time.nowIso()]);
  return { shockDrillId: id, playerReplyUci: played.uci, playerReplySan: played.san, winProbDrop: dW };
}

/** Null grades are a durable queue, never evidence of success. The injected provider owns the live-game guard. */
export async function recheckPendingShocks(db:Db,ids:IdSource,time:TimeSource,analysis?:AnalysisProvider|null,limit=5):Promise<{checked:number;pending:number;unavailable:boolean}> {
  let checked=0,unavailable=false;
  if(analysis){
    const rows=await db.all<{id:string;injected_uci:string;player_reply_uci:string;fen_before:string}>(`SELECT s.id,s.injected_uci,s.player_reply_uci,o.fen_before FROM shock_drills s
      JOIN repertoire_nodes n ON n.id=s.repertoire_node_id JOIN repertoire_nodes o ON o.id=n.parent_id
      WHERE s.win_prob_drop IS NULL AND s.player_reply_uci IS NOT NULL ORDER BY s.created_at,s.id LIMIT ?`,[Math.max(1,Math.min(20,Math.floor(limit)))]);
    for(const row of rows){
      const pos=positionFromFen(row.fen_before);
      if(!playUci(pos,row.injected_uci))throw new Error('A pending surprise move is no longer legal in its saved position.');
      const beforeFen=fenOf(pos);
      if(!playUci(pos,row.player_reply_uci))throw new Error('A pending surprise reply is no longer legal in its saved position.');
      let loss:number;
      try{
        const before=cpOf((await analysis.analyse(beforeFen,{depth:14})).lines[0]);
        const after=cpOf((await analysis.analyse(fenOf(pos),{depth:14})).lines[0]);
        if(before===null||after===null){unavailable=true;break;}
        loss=Math.round(Math.max(0,winProb(before)-winProb(-after))*100)/100;
      }catch{unavailable=true;break;} // Offline or a live lock leaves the saved answer pending for a later session.
      const changed=await db.run('UPDATE shock_drills SET win_prob_drop=? WHERE id=? AND win_prob_drop IS NULL',[loss,row.id]);
      if(changed.changes){checked++;await audit(db,ids,time,'SHOCK_VERIFIED',{shockDrillId:row.id,winProbDrop:loss});}
    }
  }
  const pending=Number((await db.get<{n:number}>('SELECT COUNT(*) AS n FROM shock_drills WHERE win_prob_drop IS NULL AND player_reply_uci IS NOT NULL'))?.n??0);
  return{checked,pending,unavailable:unavailable||!analysis&&pending>0};
}

/** 1-click addition (BRD §3.6): adds the injected opponent move and the player's reply to the tree. */
export async function addShockToRepertoire(db: Db, ids: IdSource, time: TimeSource, shockDrillId: string): Promise<{ opponentNodeId: string; playerNodeId: string }> {
  const s = await db.get<{ repertoire_node_id: string | null; injected_uci: string; player_reply_uci: string }>('SELECT * FROM shock_drills WHERE id = ?', [shockDrillId]);
  if (!s?.repertoire_node_id) throw new Error('Shock drill has no anchor node');
  const anchor = await getNode(db, s.repertoire_node_id);
  const opp = anchor?.parent_id ? await getNode(db, anchor.parent_id) : undefined;
  if (!anchor || !opp) throw new Error('Anchor/opponent node missing');
  const rep = (await getRepertoire(db, anchor.repertoire_id))!;
  return db.transaction(async (tx) => {
    const o = await upsertNode(tx, ids, time, { repertoireId: rep.id, parentId: opp.parent_id, fenBefore: opp.fen_before, uci: s.injected_uci, playerColor: rep.color });
    const oRow = (await getNode(tx, o.id))!;
    const p = await upsertNode(tx, ids, time, { repertoireId: rep.id, parentId: o.id, fenBefore: oRow.fen_after, uci: s.player_reply_uci, playerColor: rep.color });
    await tx.run('UPDATE shock_drills SET added_to_repertoire = 1 WHERE id = ?', [shockDrillId]);
    if (o.created || p.created) await tx.run('UPDATE repertoires SET version = version + 1, updated_at = ? WHERE id = ?', [time.nowIso(), rep.id]);
    return { opponentNodeId: o.id, playerNodeId: p.id };
  });
}

/**
 * In-memory SRS session. Cards are answered once each; a wrong answer re-queues the card at the end
 * (logged with was_first_try = 0 on the retry). There is deliberately no undo / takeback method.
 */
export class SrsSession {
  private queue: SessionItem[];
  readonly results: (ReviewOutcome | ShockOutcome)[] = [];
  constructor(private readonly db: Db, private readonly ids: IdSource, private readonly time: TimeSource, items: SessionItem[], private readonly analysis?: AnalysisProvider | null) {
    this.queue = [...items];
  }
  get remaining(): number { return this.queue.length; }
  get items(): readonly SessionItem[] { return this.queue; }
  current(): SessionItem | undefined { return this.queue[0]; }

  async review(nodeId: string, playedUci: string): Promise<ReviewOutcome> {
    const i = this.queue.findIndex((it) => it.kind === 'CARD' && it.nodeId === nodeId);
    if (i < 0) throw new Error('Card is not pending in this session (answers are final)');
    const item = this.queue.splice(i, 1)[0] as SrsCardItem;
    const out = await reviewNode(this.db, this.ids, this.time, nodeId, playedUci, !item.requeued);
    if (!out.correct) this.queue.push({ ...item, requeued: true });
    this.results.push(out);
    return out;
  }

  async answerShock(anchorNodeId: string, playerReplyUci: string): Promise<ShockOutcome> {
    const i = this.queue.findIndex((it) => it.kind === 'SHOCK' && it.anchorNodeId === anchorNodeId);
    if (i < 0) throw new Error('Shock is not pending in this session');
    const item = this.queue.splice(i, 1)[0] as SrsShockItem;
    const out = await submitShockReply(this.db, this.ids, this.time, item, playerReplyUci, this.analysis);
    this.results.push(out);
    return out;
  }
}

export async function buildSession(db: Db, ids: IdSource, time: TimeSource, opts: BuildSessionOptions = {}): Promise<SrsSession> {
  return new SrsSession(db, ids, time, await buildSessionItems(db, time, opts), opts.analysis);
}

// =================================================================== opening debrief (pure + DB)
export interface TreeNode { id: string; parentId: string | null; uci: string; san: string; isPlayerMove: boolean; fenBefore?: string; fenAfter?: string }
export interface Deviation {
  /** 1-based ply of the first move that left the tree (or the ply after the last book move for END_OF_BOOK). Null if the game ended in book. */
  ply: number | null;
  by: 'PLAYER' | 'OPPONENT' | 'NONE';
  /** Book move expected at the deviation (first listed when several). */
  bookMove: string | null;
  bookMoves: string[];
  bookNodeId: string | null;
  reason: 'DEVIATION' | 'END_OF_BOOK' | 'GAME_ENDED_IN_BOOK' | 'NOT_IN_REPERTOIRE';
  inBookPlies: number;
}

/**
 * First ply where the game left the repertoire tree (path match from the start position).
 * `by` = PLAYER when the player's own move deviated; OPPONENT when the opponent's did; NONE when the line ran out
 * (END_OF_BOOK) or the game ended within book. Plies must start from the standard position with White to move.
 */
export function firstDeviation(gamePlies: { uci: string }[], tree: TreeNode[], playerColor: Color, firstMover: Color = 'WHITE'): Deviation {
  const children = new Map<string, TreeNode[]>();
  for (const n of tree) {
    const k = n.parentId ?? '';
    const arr = children.get(k) ?? [];
    arr.push(n);
    children.set(k, arr);
  }
  let parent = '';
  const prepared = new Map<string, TreeNode>();
  for (const n of tree) if (n.fenAfter) prepared.set(canonicalPositionKey(n.fenAfter), n);
  const actualPositions: string[] = [];
  if (prepared.size && firstMover === 'WHITE') {
    const p = positionFromFen(START_FEN);
    for (const m of gamePlies) {
      if (!playUci(p,m.uci)) throw new Error('This recorded opening contains an illegal move.');
      actualPositions.push(canonicalPositionKey(fenOf(p)));
    }
  }
  for (let i = 0; i < gamePlies.length; i++) {
    const kids = children.get(parent) ?? [];
    if (!kids.length) {
      return { ply: i + 1, by: 'NONE', bookMove: null, bookMoves: [], bookNodeId: null, reason: i === 0 ? 'NOT_IN_REPERTOIRE' : 'END_OF_BOOK', inBookPlies: i };
    }
    const hit = kids.find((k) => k.uci === gamePlies[i]!.uci);
    if (!hit) {
      // Different move orders are the same preparation once they converge to the same legal position.
      const rejoin = actualPositions.findIndex((key,j) => j >= i && prepared.has(key));
      if (rejoin >= i) { parent = prepared.get(actualPositions[rejoin]!)!.id; i = rejoin; continue; }
      const mover: Color = (i % 2 === 0) === (firstMover === 'WHITE') ? 'WHITE' : 'BLACK';
      const pref = [...kids].sort((a, b) => Number(b.isPlayerMove) - Number(a.isPlayerMove));
      return {
        ply: i + 1, by: mover === playerColor ? 'PLAYER' : 'OPPONENT', bookMove: pref[0]!.san, bookMoves: pref.map((k) => k.san),
        bookNodeId: pref[0]!.id, reason: 'DEVIATION', inBookPlies: i,
      };
    }
    parent = hit.id;
  }
  return { ply: null, by: 'NONE', bookMove: null, bookMoves: [], bookNodeId: null, reason: 'GAME_ENDED_IN_BOOK', inBookPlies: gamePlies.length };
}

function toTree(nodes: RepertoireNodeRow[]): TreeNode[] {
  return nodes.map((n) => ({ id: n.id, parentId: n.parent_id, uci: n.uci, san: n.san, isPlayerMove: !!n.is_player_move, fenBefore:n.fen_before,fenAfter:n.fen_after }));
}

export interface DebriefResult extends Deviation { repertoireId: string | null; briefing: Record<string, unknown> | null }

/** Debrief against every active repertoire of the player's colour; the deepest match wins. */
export async function openingDebrief(db: Db, plies: { uci: string }[], playerColor: Color): Promise<DebriefResult> {
  const reps = (await listRepertoires(db, { activeOnly: true })).filter((r) => r.color === playerColor);
  let best: DebriefResult | null = null;
  for (const r of reps) {
    const nodes = await getRepertoireNodes(db, r.id);
    const d = firstDeviation(plies, toTree(nodes), playerColor);
    if (!best || d.inBookPlies > best.inBookPlies) {
      const bn = d.bookNodeId ? nodes.find((n) => n.id === d.bookNodeId) : undefined;
      best = { ...d, repertoireId: r.id, briefing: bn ? parseJson<Record<string, unknown>>(bn.concept_briefing, {}) : null };
    }
  }
  return best ?? { ...firstDeviation(plies, [], playerColor), repertoireId: null, briefing: null };
}

/** Debriefs a stored game (game_moves) and records repertoire_exit_ply / repertoire_exit_by on `games`. */
export async function debriefGame(db: Db, gameId: string): Promise<DebriefResult> {
  const g = await db.get<{ player_color: Color }>('SELECT player_color FROM games WHERE id = ?', [gameId]);
  if (!g) throw new Error(`Unknown game ${gameId}`);
  const moves = await db.all<{ uci: string }>('SELECT uci FROM game_moves WHERE game_id = ? ORDER BY ply', [gameId]);
  const d = await openingDebrief(db, moves, g.player_color);
  await db.run('UPDATE games SET repertoire_exit_ply = ?, repertoire_exit_by = ? WHERE id = ?', [d.ply, d.by, gameId]);
  return d;
}

// =================================================================== retention (FR-STAT-03, BO-01)
export interface LineRetention { leafNodeId: string; sanLine: string[]; firstTryReviews: number; firstTryCorrect: number; retentionPct: number | null }

/** Per-line retention: line = root-to-leaf path; first-try correct / first-try reviews over its player nodes. */
export async function lineRetention(db: Db, repertoireId: string, sinceIso?: string): Promise<LineRetention[]> {
  const nodes = await getRepertoireNodes(db, repertoireId);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const hasChild = new Set(nodes.map((n) => n.parent_id).filter((x): x is string => !!x));
  const logs = await db.all<{ repertoire_node_id: string; is_correct: number }>(
    `SELECT l.repertoire_node_id, l.is_correct FROM srs_review_log l JOIN repertoire_nodes n ON n.id = l.repertoire_node_id
     WHERE n.repertoire_id = ? AND l.was_first_try = 1 AND l.reviewed_at >= ?`, [repertoireId, sinceIso ?? '']);
  const stat = new Map<string, { t: number; c: number }>();
  for (const l of logs) {
    const node = byId.get(l.repertoire_node_id);
    if (!node) continue;
    const key = canonicalPositionKey(node.fen_before);
    const s = stat.get(key) ?? { t: 0, c: 0 };
    s.t++; s.c += l.is_correct;
    stat.set(key, s);
  }
  const out: LineRetention[] = [];
  for (const leaf of nodes.filter((n) => !hasChild.has(n.id))) {
    const path = repertoirePath(leaf, byId);
    let t = 0, c = 0;
    const counted = new Set<string>();
    for (const n of path) { const key = canonicalPositionKey(n.fen_before), s = stat.get(key);
      if (s && n.is_player_move && !counted.has(key)) { t += s.t; c += s.c; counted.add(key); } }
    out.push({ leafNodeId: leaf.id, sanLine: path.map((n) => n.san), firstTryReviews: t, firstTryCorrect: c, retentionPct: t ? (100 * c) / t : null });
  }
  return out;
}

/** Per-arsenal (repertoire) first-try retention; also stores repertoires.retention_pct. */
export async function arsenalRetention(db: Db, time: TimeSource, sinceIso?: string, repertoireId?: string): Promise<{ repertoireId: string; arsenalType: ArsenalType; retentionPct: number | null; reviews: number }[]> {
  const params = repertoireId === undefined ? [sinceIso ?? ''] : [sinceIso ?? '', repertoireId];
  const rows = await db.all<{ id: string; arsenal_type: ArsenalType; t: number; c: number | null }>(
    `SELECT r.id, r.arsenal_type, COUNT(l.id) AS t, SUM(l.is_correct) AS c FROM repertoires r
     LEFT JOIN repertoire_nodes n ON n.repertoire_id = r.id
     LEFT JOIN srs_review_log l ON l.repertoire_node_id = n.id AND l.was_first_try = 1 AND l.reviewed_at >= ?
     ${repertoireId === undefined ? '' : 'WHERE r.id = ?'} GROUP BY r.id`, params);
  const out = rows.map((r) => ({ repertoireId: r.id, arsenalType: r.arsenal_type, reviews: r.t, retentionPct: r.t ? (100 * (r.c ?? 0)) / r.t : null }));
  for (const r of out) await db.run('UPDATE repertoires SET retention_pct = ?, updated_at = ? WHERE id = ?', [r.retentionPct, time.nowIso(), r.repertoireId]);
  return out;
}


