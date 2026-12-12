// Endgame suite (FR-END-01..05): curriculum from seeded (build-verified) lessons, Syzygy Torture feedback, decomposition
// drills from the player's own endgames, and practical-sparring metrics.
//
// Honesty rules (FR-END-01): a curriculum position is labelled TABLEBASE only when tablebase_verified holds a real Syzygy
// result for it (shipped from a build-time MATCH, or cached from a live Lichess probe) that agrees with the lesson's goal.
// Everything else is labelled ENGINE ("engine/literature-verified") — never claimed exact.
// Syzygy Torture (FR-END-02): online, every position is probed live via the TablebasePort; offline, only positions that
// already have a tablebase_verified row can be used (TablebasePort answers from that table without network).
import { Chess, SquareSet } from 'chessops';
import { makeFen, parseFen } from 'chessops/fen';
import type { Db, IdSource, TimeSource } from '../shared/platform';
import type { TablebasePort, TablebaseResult } from '../shared/ports';
import type { Color } from '../shared/types';
import { detectPhase } from './featureExtractor';

export type EndgameGoal = 'WIN' | 'DRAW';
export type EndgameVerification = 'TABLEBASE' | 'ENGINE';
export const VERIFICATION_LABEL: Record<EndgameVerification, string> = { TABLEBASE: 'Tablebase-verified (exact)', ENGINE: 'Engine/literature-verified' };
export const MAX_TB_PIECES = 7;

export interface CurriculumPosition {
  id: string; itemId: string; positionId: string; title: string; fen: string; playerColor: Color; goal: EndgameGoal;
  verification: EndgameVerification; verificationLabel: string; pieces: number; level: string; theme: string; order: number;
  explanation: string; bestSan: string | null; solutionSan: string[];
}

const normFen = (fen: string) => fen.trim().split(/\s+/).slice(0, 4).join(' ');
export const pieceCount = (fen: string) => (fen.split(' ')[0] ?? '').replace(/[^a-zA-Z]/g, '').length;
const sideOf = (fen: string): Color => (fen.split(' ')[1] === 'b' ? 'BLACK' : 'WHITE');

/** Does a tablebase WDL (side to move) satisfy the lesson goal for the side to move? */
export function wdlMatchesGoal(wdl: number, goal: EndgameGoal): boolean {
  return goal === 'WIN' ? wdl === 2 : wdl > -2 && wdl < 2;
}

async function tbRow(db: Db, fen: string): Promise<{ wdl: number; dtz: number | null; best_moves: string } | undefined> {
  return db.get('SELECT wdl, dtz, best_moves FROM tablebase_verified WHERE fen_normalized = ?', [normFen(fen)]);
}

interface LessonBody {
  kind: string; order?: number; level?: string; theme?: string; goal?: EndgameGoal; explanation?: string;
  positions?: Array<{ id: string; fen: string; solve_fen?: string; side_to_move?: Color; best_move_san?: string; line_san?: string[] }>;
}

/** FR-END-01: published endgame lessons, in curriculum order. */
export async function curriculum(db: Db): Promise<CurriculumPosition[]> {
  const rows = await db.all<{ id: string; title: string; body: string }>(
    "SELECT id, title, body FROM content_items WHERE content_type = 'ENDGAME_LESSON' AND published = 1");
  const verified = new Map((await db.all<{ fen_normalized: string; wdl: number }>('SELECT fen_normalized, wdl FROM tablebase_verified')).map((r) => [r.fen_normalized, r]));
  const out: CurriculumPosition[] = [];
  for (const r of rows) {
    const b = JSON.parse(r.body) as LessonBody;
    const goal: EndgameGoal = b.goal === 'DRAW' ? 'DRAW' : 'WIN';
    for (const p of b.positions ?? []) {
      const fen = p.solve_fen ?? p.fen;
      const row = pieceCount(fen) <= MAX_TB_PIECES ? verified.get(normFen(fen)) : undefined;
      const verification: EndgameVerification = row && wdlMatchesGoal(row.wdl, goal) ? 'TABLEBASE' : 'ENGINE';
      out.push({
        id: `${r.id}:${p.id}`, itemId: r.id, positionId: p.id, title: r.title, fen, playerColor: p.side_to_move ?? sideOf(fen), goal,
        verification, verificationLabel: VERIFICATION_LABEL[verification], pieces: pieceCount(fen), level: b.level ?? '', theme: b.theme ?? '',
        order: b.order ?? 999, explanation: b.explanation ?? '', bestSan: p.best_move_san ?? null, solutionSan: p.line_san ?? (p.best_move_san ? [p.best_move_san] : []),
      });
    }
  }
  return out.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
}

const CURRICULUM_STARTED = 'ENDGAME_CURRICULUM_STARTED';
const MASTERY_TARGET = 3;
const CLEAN_DRAW_REASONS = new Set(['STALEMATE', 'INSUFFICIENT_MATERIAL', 'THREEFOLD_CLAIM', 'FIFTY_MOVE_CLAIM', 'FIVEFOLD', 'SEVENTY_FIVE_MOVE']);

export interface EndgameMastery { cleanCompletions: number; required: typeof MASTERY_TARGET; mastered: boolean }

function chessAt(fen: string): Chess | null {
  const setup = parseFen(fen);
  if (setup.isErr) return null;
  const position = Chess.fromSetup(setup.value);
  return position.isOk ? position.value : null;
}

function masteryKey(fen: string, color: Color): string | null {
  const position = chessAt(fen);
  return position ? `${color}|${makeFen(position.toSetup())}` : null;
}

interface MasteryGame { id: string; starting_fen: string; current_fen: string; player_color: Color; result: string; termination_reason: string }

function cleanCompletion(game: MasteryGame, goal: EndgameGoal): boolean {
  if (goal === 'WIN') {
    const playerWin = game.player_color === 'WHITE' ? '1-0' : '0-1';
    if (game.result !== playerWin || game.termination_reason !== 'CHECKMATE') return false;
    const end = chessAt(game.current_fen);
    return !!end?.isCheckmate() && (end.turn === 'white' ? 'BLACK' : 'WHITE') === game.player_color;
  }
  if (game.result !== '1/2-1/2' || !CLEAN_DRAW_REASONS.has(game.termination_reason)) return false;
  const end = chessAt(game.current_fen);
  return !!end && (game.termination_reason !== 'STALEMATE' || end.isStalemate());
}

/** Call inside the game-created transaction, once the stored ENDGAME row is available. */
export async function recordCurriculumStart(db: Db, ids: IdSource, time: TimeSource, gameId: string, lessonId: string): Promise<void> {
  const game = await db.get<{ starting_fen: string; player_color: Color }>(
    "SELECT starting_fen, player_color FROM games WHERE id = ? AND source = 'IN_APP_ENDGAME' AND status = 'ACTIVE'", [gameId]);
  const lesson = (await curriculum(db)).find((p) => p.id === lessonId);
  if (!game || !lesson) throw new Error('Start the selected endgame lesson first.');
  const key = masteryKey(game.starting_fen, game.player_color);
  if (!key || key !== masteryKey(lesson.fen, lesson.playerColor)) throw new Error('The game must use the lesson’s starting position and side.');
  const markers = await db.all<{ lesson_id: string | null }>(
    "SELECT json_extract(detail, '$.lessonId') AS lesson_id FROM audit_log WHERE event = ? AND json_extract(detail, '$.gameId') = ?", [CURRICULUM_STARTED, gameId]);
  if (markers.length) {
    if (markers.every((marker) => marker.lesson_id === lessonId)) return;
    throw new Error('This game already belongs to a different endgame lesson.');
  }
  await db.run('INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)', [ids.newId(), CURRICULUM_STARTED, JSON.stringify({ gameId, lessonId }), time.nowIso()]);
}

/** F098: clean progress comes from unique, completed games that actually reached the lesson goal on the board. */
export async function curriculumMastery(db: Db, published?: readonly CurriculumPosition[]): Promise<Map<string, EndgameMastery>> {
  const positions = published ?? await curriculum(db);
  const byStart = new Map<string, CurriculumPosition[]>();
  for (const lesson of positions) {
    const key = masteryKey(lesson.fen, lesson.playerColor);
    if (!key) continue;
    const matching = byStart.get(key) ?? [];
    matching.push(lesson);
    byStart.set(key, matching);
  }
  const markerRows = await db.all<{ game_id: string | null; lesson_id: string | null }>(
    "SELECT json_extract(detail, '$.gameId') AS game_id, json_extract(detail, '$.lessonId') AS lesson_id FROM audit_log WHERE event = ?", [CURRICULUM_STARTED]);
  const markers = new Map<string, string | null>();
  for (const row of markerRows) {
    if (typeof row.game_id !== 'string') continue;
    const id = typeof row.lesson_id === 'string' ? row.lesson_id : null;
    const previous = markers.get(row.game_id);
    markers.set(row.game_id, previous === undefined || previous === id ? id : null);
  }
  const games = await db.all<MasteryGame>(
    `SELECT g.id, g.starting_fen, g.current_fen, g.player_color, g.result, g.termination_reason FROM games g
     WHERE g.source = 'IN_APP_ENDGAME' AND g.status = 'COMPLETED' AND g.completed_at IS NOT NULL AND g.termination_reason IS NOT NULL
       AND EXISTS (SELECT 1 FROM game_moves m WHERE m.game_id = g.id AND m.side = g.player_color)`);
  const counts = new Map<string, number>();
  for (const game of games) {
    const key = masteryKey(game.starting_fen, game.player_color);
    const candidates = key ? byStart.get(key) : undefined;
    if (!candidates) continue;
    const marker = markers.get(game.id);
    // A legacy game can earn credit only when exactly one lesson matches. A marker always limits credit to its lesson.
    const lesson = marker === undefined ? (candidates.length === 1 ? candidates[0] : undefined) : candidates.find((p) => p.id === marker);
    if (lesson && cleanCompletion(game, lesson.goal)) counts.set(lesson.id, (counts.get(lesson.id) ?? 0) + 1);
  }
  return new Map(positions.map((lesson) => {
    const cleanCompletions = counts.get(lesson.id) ?? 0;
    return [lesson.id, { cleanCompletions, required: MASTERY_TARGET, mastered: cleanCompletions >= MASTERY_TARGET }];
  }));
}

// ------------------------------------------------------------------------------------------------ Syzygy Torture
export interface TortureEntry extends CurriculumPosition { available: boolean; reason: string | null }

/** FR-END-02: online = all ≤ 7-piece curriculum positions; offline = pre-verified (tablebase_verified) ones only. */
export async function tortureList(db: Db, online: boolean): Promise<TortureEntry[]> {
  return (await curriculum(db)).filter((p) => p.pieces <= MAX_TB_PIECES).map((p) => {
    const available = online || p.verification === 'TABLEBASE';
    return { ...p, available, reason: available ? null : 'Needs internet: this position has no stored tablebase result yet' };
  });
}

export interface TortureFeedback {
  available: boolean; source: 'LIVE' | 'PRE_VERIFIED' | null; message: string;
  playerWdlBefore?: number; playerWdlAfter?: number; dtzAfter?: number | null; resultKept?: boolean; fiftyMoveWarning?: boolean;
  bestMovesBefore?: string[];
}

const WDL_WORD: Record<number, string> = { 2: 'winning', 1: 'winning, but the 50-move rule saves the defender', 0: 'a draw', [-1]: 'losing, but the 50-move rule saves you', [-2]: 'losing' };

/**
 * Exact feedback for the player's last move in an ENDGAME (teaching) game (FR-END-02, FR-END-05). Tournament games are
 * refused. Offline only positions with a stored tablebase result get feedback.
 */
export async function tortureFeedback(db: Db, tb: TablebasePort, online: boolean, gameId: string): Promise<TortureFeedback> {
  const g = await db.get<{ source: string; player_color: Color; status: string }>('SELECT source, player_color, status FROM games WHERE id = ?', [gameId]);
  if (!g) throw new Error('Unknown game');
  if (g.source !== 'IN_APP_ENDGAME') throw new Error('Exact tablebase feedback is only given in endgame practice (tournament games stay silent)');
  const mv = await db.get<{ fen_before: string; fen_after: string }>(
    'SELECT fen_before, fen_after FROM game_moves WHERE game_id = ? AND side = ? ORDER BY ply DESC LIMIT 1', [gameId, g.player_color]);
  if (!mv) return { available: false, source: null, message: 'Make a move first.' };
  if (pieceCount(mv.fen_before) > MAX_TB_PIECES) return { available: false, source: null, message: 'More than 7 pieces: no tablebase answer exists.' };
  const probe = async (fen: string): Promise<TablebaseResult | null> => tb.probe(fen, { interactive: true });
  const before = await probe(mv.fen_before);
  const after = await probe(mv.fen_after);
  if (!before || !after) {
    return { available: false, source: null, message: online ? 'The tablebase did not answer in time; keep playing.' : 'Exact feedback needs internet for positions that were not pre-verified.' };
  }
  const wb = before.wdl;
  const wa = -after.wdl; // after the move the opponent is to move
  const halfmoves = Number(mv.fen_after.split(' ')[4] ?? '0') || 0;
  const fiftyMoveWarning = wa > 0 && after.dtz !== null && Math.abs(after.dtz) + halfmoves > 100;
  const resultKept = wa >= wb;
  const parts = [resultKept ? `${wa >= 0 ? 'Good: the position' : 'The position'} is still ${WDL_WORD[wa] ?? 'unchanged'}.` : `That move changed the result: ${WDL_WORD[wb]} → ${WDL_WORD[wa]}.`];
  if (after.dtz !== null && wa !== 0) parts.push(`DTZ ${Math.abs(after.dtz)}.`);
  if (fiftyMoveWarning) parts.push('Careful: at this pace the 50-move rule would make it a draw.');
  return {
    available: true, source: online ? 'LIVE' : 'PRE_VERIFIED', message: parts.join(' '), playerWdlBefore: wb, playerWdlAfter: wa,
    dtzAfter: after.dtz, resultKept, fiftyMoveWarning, bestMovesBefore: before.bestMoves,
  };
}

// ------------------------------------------------------------------------------------------------ decomposition (FR-END-03)
export interface DecompositionSource { id: string; gameId: string; ply: number; fen: string; playerColor: Color; goal: EndgameGoal; eco: string | null; fromRepertoire: boolean }
export interface DecompositionStep {
  sourceId: string; index: number; total: number; fen: string; playerColor: Color; goal: EndgameGoal; pieces: number;
  label: string; stripped: string[]; done: boolean;
}

const ROLE_LETTER: Record<string, string> = { knight: 'n', bishop: 'b', rook: 'r', queen: 'q' };
const ROLE_NAME: Record<string, string> = { n: 'knights', b: 'bishops', r: 'rooks', q: 'queens' };

/** Board with only kings, pawns and the given piece letters (both colours); null when illegal or already over. */
export function stripTo(fen: string, keep: string[]): string | null {
  const setup = parseFen(fen);
  if (setup.isErr) return null;
  const s = setup.value;
  const remove: number[] = [];
  for (const [sq, piece] of s.board) {
    if (piece.role === 'king' || piece.role === 'pawn') continue;
    if (!keep.includes(ROLE_LETTER[piece.role]!)) remove.push(sq);
  }
  for (const sq of remove) s.board.take(sq);
  // Castling and en passant never matter in these endings.
  const pos = Chess.fromSetup({ ...s, castlingRights: SquareSet.empty(), epSquare: undefined });
  if (pos.isErr || pos.value.isEnd()) return null;
  return makeFen(pos.value.toSetup());
}

/** Strip → reintroduce sequence: kings+pawns, + minor pieces, + rooks, then the full position. */
export function decompositionSteps(source: DecompositionSource): Omit<DecompositionStep, 'done'>[] {
  const ladder: Array<{ keep: string[]; label: string }> = [
    { keep: [], label: 'Kings and pawns only' }, { keep: ['n', 'b'], label: 'Minor pieces back' },
    { keep: ['n', 'b', 'r'], label: 'Rooks back' }, { keep: ['n', 'b', 'r', 'q'], label: 'The full position from your game' },
  ];
  const present = new Set<string>();
  const setup = parseFen(source.fen);
  if (setup.isOk) for (const [, p] of setup.value.board) if (ROLE_LETTER[p.role]) present.add(ROLE_LETTER[p.role]!);
  const seen = new Set<string>();
  const fullKey = normFen(source.fen);
  const steps: Array<{ fen: string; label: string; stripped: string[] }> = [];
  for (const l of ladder) {
    const f = l.keep.length === 4 ? source.fen : stripTo(source.fen, l.keep);
    if (!f) continue;
    const k = normFen(f);
    if (seen.has(k) || (l.keep.length < 4 && k === fullKey)) continue; // the full position is always the last step
    seen.add(k);
    steps.push({ fen: f, label: l.label, stripped: [...present].filter((x) => !l.keep.includes(x)).map((x) => ROLE_NAME[x]!) });
  }
  return steps.map((s, index) => ({ sourceId: source.id, index, total: steps.length, fen: s.fen, playerColor: source.playerColor, goal: source.goal, pieces: pieceCount(s.fen), label: s.label, stripped: s.stripped }));
}

/** Endgames reached in the player's own games, repertoire openings first, newest first. */
export async function decompositionSources(db: Db, limit = 20): Promise<DecompositionSource[]> {
  const ecos = new Set((await db.all<{ eco_code: string }>(
    'SELECT DISTINCT n.eco_code FROM repertoire_nodes n JOIN repertoires r ON r.id = n.repertoire_id WHERE r.is_active = 1 AND n.eco_code IS NOT NULL')).map((r) => r.eco_code.toUpperCase()));
  const games = await db.all<{ id: string; player_color: Color; eco_code: string | null }>(
    "SELECT id, player_color, eco_code FROM games WHERE status = 'COMPLETED' AND source != 'IN_APP_ENDGAME' ORDER BY COALESCE(completed_at, started_at) DESC LIMIT 200");
  const out: DecompositionSource[] = [];
  const allMoves = await db.all<{ game_id: string; ply: number; fen_before: string; phase: string | null; eval_before_cp: number | null; side: Color }>(
    `SELECT m.game_id, m.ply, m.fen_before, m.phase, m.eval_before_cp, m.side FROM game_moves m JOIN games g ON g.id = m.game_id
     WHERE m.game_id IN (SELECT id FROM games WHERE status = 'COMPLETED' AND source != 'IN_APP_ENDGAME' ORDER BY COALESCE(completed_at, started_at) DESC LIMIT 200)
       AND m.side = g.player_color ORDER BY m.ply`);
  const movesByGame = new Map<string, typeof allMoves>();
  for (const m of allMoves) { const list = movesByGame.get(m.game_id) ?? []; list.push(m); movesByGame.set(m.game_id, list); }
  for (const g of games) {
    const moves = movesByGame.get(g.id) ?? [];
    const m = moves.find((x) => (x.phase ?? detectPhase(x.fen_before)) === 'ENDGAME' && pieceCount(x.fen_before) >= 4);
    if (!m) continue;
    const fromRepertoire = !!g.eco_code && ecos.has(g.eco_code.toUpperCase());
    out.push({ id: `${g.id}:${m.ply}`, gameId: g.id, ply: m.ply, fen: m.fen_before, playerColor: g.player_color,
      goal: (m.eval_before_cp ?? 0) >= 150 ? 'WIN' : 'DRAW', eco: g.eco_code, fromRepertoire });
  }
  return out.sort((a, b) => Number(b.fromRepertoire) - Number(a.fromRepertoire)).slice(0, limit);
}

/** Next undone decomposition step (of `sourceId`, or of the best source that still has one). */
export async function decompositionNext(db: Db, sourceId?: string): Promise<DecompositionStep | null> {
  const sources = await decompositionSources(db);
  const ordered = sourceId ? sources.filter((s) => s.id === sourceId) : sources;
  const verified = new Map((await db.all<{ fen_normalized: string; wdl: number }>('SELECT fen_normalized, wdl FROM tablebase_verified')).map((r) => [r.fen_normalized, r.wdl]));
  const finished = await db.all<{ starting_fen: string; result: string; player_color: Color }>("SELECT starting_fen, result, player_color FROM games WHERE source = 'IN_APP_ENDGAME' AND status = 'COMPLETED'");
  for (const src of ordered) {
    for (const st of decompositionSteps(src)) {
      let goal = src.goal;
      if (normFen(st.fen) !== normFen(src.fen)) {
        const exact = verified.get(normFen(st.fen));
        if (exact === undefined || exact < 0) continue; // Removing pieces changes the result: never copy the full-position claim.
        goal = exact === 2 ? 'WIN' : 'DRAW';
      }
      const done = finished.some((g) => normFen(g.starting_fen) === normFen(st.fen) && g.player_color === st.playerColor
        && (g.result === (g.player_color === 'WHITE' ? '1-0' : '0-1') || goal === 'DRAW' && g.result === '1/2-1/2'));
      if (!done) return { ...st, goal, done: false };
    }
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ practical sparring (FR-END-04)
export interface EndgameSparringMetrics {
  kind: 'ENDGAME_SPARRING'; goal: EndgameGoal | null; outcome: 'WIN' | 'DRAW' | 'LOSS'; playerMoves: number; dtzAtStart: number | null;
  converted: boolean | null; conversionMoves: number | null; fortressHeld: boolean | null; maxHalfmoveClock: number;
  fiftyMoveRisk: boolean; fiftyMoveClaimed: boolean; termination: string | null;
}

/** Computes and stores games.resistance_metrics for a completed ENDGAME game. Returns null for other games. */
export async function recordSparringMetrics(db: Db, gameId: string): Promise<EndgameSparringMetrics | null> {
  const g = await db.get<{ source: string; status: string; result: string; player_color: Color; starting_fen: string; termination_reason: string | null }>(
    'SELECT source, status, result, player_color, starting_fen, termination_reason FROM games WHERE id = ?', [gameId]);
  if (!g || g.source !== 'IN_APP_ENDGAME' || g.status !== 'COMPLETED') return null;
  const moves = await db.all<{ side: Color; fen_after: string }>('SELECT side, fen_after FROM game_moves WHERE game_id = ? ORDER BY ply', [gameId]);
  const start = normFen(g.starting_fen);
  const lesson = (await curriculum(db)).find((p) => normFen(p.fen) === start);
  const steps = lesson ? [] : (await decompositionSources(db)).flatMap(decompositionSteps);
  const goal: EndgameGoal | null = lesson?.goal ?? steps.find((s) => normFen(s.fen) === start)?.goal ?? null;
  const won = (g.result === '1-0') === (g.player_color === 'WHITE') && g.result !== '1/2-1/2' && g.result !== '*';
  const outcome: EndgameSparringMetrics['outcome'] = g.result === '1/2-1/2' ? 'DRAW' : won ? 'WIN' : 'LOSS';
  const playerMoves = moves.filter((m) => m.side === g.player_color).length;
  const maxHalfmoveClock = moves.reduce((a, m) => Math.max(a, Number(m.fen_after.split(' ')[4] ?? '0') || 0), 0);
  const row = await tbRow(db, g.starting_fen);
  const term = g.termination_reason;
  const fiftyEnded = term === 'FIFTY_MOVE_CLAIM' || term === 'SEVENTY_FIVE_MOVE';
  const m: EndgameSparringMetrics = {
    kind: 'ENDGAME_SPARRING', goal, outcome, playerMoves, dtzAtStart: row?.dtz ?? null,
    converted: goal === 'WIN' ? outcome === 'WIN' : null, conversionMoves: goal === 'WIN' && outcome === 'WIN' ? playerMoves : null,
    fortressHeld: goal === 'DRAW' ? outcome !== 'LOSS' : null, maxHalfmoveClock,
    fiftyMoveRisk: goal === 'WIN' && (fiftyEnded || maxHalfmoveClock >= 80), fiftyMoveClaimed: goal === 'DRAW' && term === 'FIFTY_MOVE_CLAIM', termination: term,
  };
  await db.run('UPDATE games SET resistance_metrics = ? WHERE id = ?', [JSON.stringify(m), gameId]);
  return m;
}

export interface SparringSummary {
  games: number; conversionRate: number | null; avgConversionMoves: number | null; fortressRate: number | null;
  fiftyMoveIncidents: number; fiftyMoveClaims: number;
}

export async function sparringSummary(db: Db): Promise<SparringSummary> {
  const rows = await db.all<{ resistance_metrics: string | null }>("SELECT resistance_metrics FROM games WHERE source = 'IN_APP_ENDGAME' AND status = 'COMPLETED' AND resistance_metrics IS NOT NULL");
  const ms = rows.map((r) => JSON.parse(r.resistance_metrics!) as EndgameSparringMetrics).filter((m) => m.kind === 'ENDGAME_SPARRING');
  const wins = ms.filter((m) => m.goal === 'WIN');
  const draws = ms.filter((m) => m.goal === 'DRAW');
  const conv = wins.filter((m) => m.converted && m.conversionMoves !== null);
  return {
    games: ms.length,
    conversionRate: wins.length ? wins.filter((m) => m.converted).length / wins.length : null,
    avgConversionMoves: conv.length ? Math.round(conv.reduce((a, m) => a + m.conversionMoves!, 0) / conv.length) : null,
    fortressRate: draws.length ? draws.filter((m) => m.fortressHeld).length / draws.length : null,
    fiftyMoveIncidents: ms.filter((m) => m.fiftyMoveRisk).length, fiftyMoveClaims: ms.filter((m) => m.fiftyMoveClaimed).length,
  };
}
