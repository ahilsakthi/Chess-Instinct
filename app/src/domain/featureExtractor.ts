// Deterministic feature extraction for the 4-layer coach (BRD §3.4 step 2, §3.5 structural flags).
// Pure functions on FENs and UCI lines, built on chessops. No engine calls, no randomness, no AI.
//
// Vocabulary used in every rule below:
//   mover    = the side that played the move being explained (the "victim" of any tactic)
//   opponent = the other side (the side that can punish the move)
//   fenAfter = position after the played move (opponent to move)
//   refutation = engine PV from fenAfter (opponent's moves are plies 0, 2, 4, ...)
//   value    = P1 N3 B3 R5 Q9 K100
//   attacked(sq, by) = squares attacked directly (no x-rays) using chessops attack tables
//   defended(sq)     = attacked by the piece's own side
import { Chess, normalizeMove, castlingSide, type Position } from 'chessops/chess';
import { parseFen, makeFen } from 'chessops/fen';
import { makeSan, makeSanAndPlay } from 'chessops/san';
import {
  attacks, between, ray, bishopAttacks, kingAttacks, knightAttacks, pawnAttacks, rookAttacks,
} from 'chessops/attacks';
import { SquareSet } from 'chessops/squareSet';
import { makeSquare, opposite, parseUci, squareFile, squareRank } from 'chessops/util';
import type { Board } from 'chessops/board';
import type { Color, NormalMove, Role, Square } from 'chessops/types';
import type { Phase } from '../shared/types';

// ------------------------------------------------------------------ vocabulary
export const TACTICAL_MOTIFS = [
  'HANGING_PIECE', 'FORK', 'PIN', 'SKEWER', 'DISCOVERED_ATTACK', 'BACK_RANK_WEAKNESS', 'OVERLOADED_DEFENDER', 'MATE_THREAT',
] as const;
export type TacticalMotif = (typeof TACTICAL_MOTIFS)[number];

export const POSITIONAL_LAWS = [
  'OUTPOST_GIVEN', 'ISOLATED_PAWN_CREATED', 'BACKWARD_PAWN_CREATED', 'KING_SHELTER_WEAKENED',
  'OPEN_FILE_SURRENDERED', 'BAD_BISHOP', 'CASTLING_RIGHTS_LOST', 'PIECE_UNDEVELOPED',
] as const;
export type PositionalLaw = (typeof POSITIONAL_LAWS)[number];

/** Structural degradation flags used by the Root-Cause Backtracker (BRD §3.5 step 2). */
export const STRUCTURAL_LAWS: readonly PositionalLaw[] = [
  'ISOLATED_PAWN_CREATED', 'BACKWARD_PAWN_CREATED', 'OPEN_FILE_SURRENDERED', 'CASTLING_RIGHTS_LOST', 'KING_SHELTER_WEAKENED',
] as const;

export const VALUE: Record<Role, number> = { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 100 };

export interface Finding { code: TacticalMotif | PositionalLaw; squares: string[]; note: string; }

export interface FeatureInput {
  fenBefore: string;
  playedUci: string;
  /** Engine PV (UCI) from the position after the played move. Truncated at the first illegal move. */
  refutationUci?: string[];
  /** Engine mate score of the refutation from the opponent's view (+n = opponent mates in n). */
  refutationMate?: number | null;
}

export interface FeatureReport {
  tacticalMotifs: TacticalMotif[];
  positionalLaws: PositionalLaw[];
  highlightedSquares: string[];
  findings: Finding[];
  fenAfter: string;
}

// ------------------------------------------------------------------ board utilities
/** Parses a FEN into a legal standard-chess position. Throws on invalid/illegal FEN. */
export function positionFromFen(fen: string): Chess {
  const setup = parseFen(fen);
  if (setup.isErr) throw new Error(`invalid FEN: ${fen}`);
  const pos = Chess.fromSetup(setup.value);
  if (pos.isErr) throw new Error(`illegal position: ${fen}`);
  return pos.value;
}

/** UCI → legal chessops move (handles engine castling notation e1g1). Undefined if illegal. */
export function uciToMove(pos: Position, uci: string): NormalMove | undefined {
  const m = parseUci(uci);
  if (!m || !('from' in m)) return undefined;
  const n = normalizeMove(pos, m) as NormalMove;
  return pos.isLegal(n) ? n : undefined;
}

/** Plays one UCI move on a FEN and returns the new FEN. Throws if illegal. */
export function applyUci(fen: string, uci: string): string {
  const pos = positionFromFen(fen);
  const m = uciToMove(pos, uci);
  if (!m) throw new Error(`illegal move ${uci} in ${fen}`);
  pos.play(m);
  return makeFen(pos.toSetup());
}

/** SAN of one UCI move from a FEN (throws if illegal). */
export function uciToSan(fen: string, uci: string): string {
  const pos = positionFromFen(fen);
  const m = uciToMove(pos, uci);
  if (!m) throw new Error(`illegal move ${uci} in ${fen}`);
  return makeSan(pos, m);
}

/** Converts a UCI line to SAN, stopping at the first illegal move or after maxPlies. */
export function uciLineToSan(fen: string, ucis: readonly string[], maxPlies = Infinity): string[] {
  const pos = positionFromFen(fen);
  const out: string[] = [];
  for (const u of ucis) {
    if (out.length >= maxPlies) break;
    const m = uciToMove(pos, u);
    if (!m) break;
    out.push(makeSanAndPlay(pos, m));
  }
  return out;
}

/**
 * Phase heuristic used when the caller does not supply one:
 * ENDGAME if total non-pawn material (N/B 3, R 5, Q 9) <= 26, and queen positions have
 * at most 8 phase units (minor 1, rook 2, queen 4). This retains queen-only endings but
 * avoids treating queen-and-rook attacks as endings merely because material was traded.
 * OPENING if fullmove <= 12 and not endgame; otherwise MIDDLEGAME.
 */
export function detectPhase(fen: string): Phase {
  const pos = positionFromFen(fen);
  let mat = 0;
  let phaseUnits = 0;
  for (const [, p] of pos.board) if (p.role !== 'pawn' && p.role !== 'king') {
    mat += VALUE[p.role]; phaseUnits += p.role === 'queen' ? 4 : p.role === 'rook' ? 2 : 1;
  }
  if (mat <= 26 && (pos.board.queen.isEmpty() || phaseUnits <= 8)) return 'ENDGAME';
  if (pos.fullmoves <= 12) return 'OPENING';
  return 'MIDDLEGAME';
}

const sq = (s: Square) => makeSquare(s);
const relRank = (c: Color, s: Square) => (c === 'white' ? squareRank(s) : 7 - squareRank(s));

/** Pieces of `color` directly attacking `s` (no x-rays). */
export function attackersOf(board: Board, s: Square, color: Color, occupied: SquareSet = board.occupied): SquareSet {
  return board[color].intersect(
    rookAttacks(s, occupied).intersect(board.rooksAndQueens())
      .union(bishopAttacks(s, occupied).intersect(board.bishopsAndQueens()))
      .union(knightAttacks(s).intersect(board.knight))
      .union(kingAttacks(s).intersect(board.king))
      .union(pawnAttacks(opposite(color), s).intersect(board.pawn)),
  );
}

function pieceAttacks(board: Board, s: Square): SquareSet {
  const p = board.get(s);
  return p ? attacks(p, s, board.occupied) : SquareSet.empty();
}

const isSlider = (r: Role | undefined) => r === 'bishop' || r === 'rook' || r === 'queen';
function slidesAlong(role: Role, a: Square, b: Square): boolean {
  if (ray(a, b).isEmpty()) return false;
  const ortho = squareFile(a) === squareFile(b) || squareRank(a) === squareRank(b);
  return role === 'queen' || (ortho ? role === 'rook' : role === 'bishop');
}

// ------------------------------------------------------------------ context
interface Ctx {
  before: Chess;
  after: Chess;
  mover: Color;
  opp: Color;
  played: NormalMove;
  playedRole: Role;
  capturedValue: number;
  /** refPos[i] = position before refutation ply i; refPos[refMoves.length] = final. refPos[0] = after. */
  refPos: Chess[];
  refMoves: NormalMove[];
  refutationMate: number | null;
}

function buildCtx(input: FeatureInput): Ctx {
  const before = positionFromFen(input.fenBefore);
  const played = uciToMove(before, input.playedUci);
  if (!played) throw new Error(`illegal played move ${input.playedUci}`);
  const playedRole = before.board.getRole(played.from)!;
  const cap = before.board.get(played.to);
  const capturedValue = cap && cap.color !== before.turn ? VALUE[cap.role]
    : (playedRole === 'pawn' && squareFile(played.from) !== squareFile(played.to) ? 1 : 0);
  const after = before.clone();
  after.play(played);
  const refPos: Chess[] = [after.clone()];
  const refMoves: NormalMove[] = [];
  const cur = after.clone();
  for (const u of input.refutationUci ?? []) {
    const m = uciToMove(cur, u);
    if (!m) break;
    cur.play(m);
    refMoves.push(m);
    refPos.push(cur.clone());
  }
  return {
    before, after, mover: before.turn, opp: after.turn, played, playedRole, capturedValue,
    refPos, refMoves, refutationMate: input.refutationMate ?? null,
  };
}

/** Opponent (attacker) ply indices in the refutation, limited to the first `n` of them. */
function attackerPlies(ctx: Ctx, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < ctx.refMoves.length && out.length < n; i += 2) out.push(i);
  return out;
}

/** True when an opponent move among its first `n` refutation moves captures on `s`. */
function refutationCapturesOn(ctx: Ctx, squares: Square[], n = 3): boolean {
  for (const i of attackerPlies(ctx, n)) {
    const m = ctx.refMoves[i]!;
    const victimHere = ctx.refPos[i]!.board.get(m.to);
    if (squares.includes(m.to) && victimHere && victimHere.color === ctx.mover) return true;
  }
  return false;
}

// ------------------------------------------------------------------ tactical detectors
/**
 * HANGING_PIECE — in fenAfter, a mover piece X (value >= 3, not the king) is attacked by the opponent and
 *   expected loss >= 2, after legal captures and recaptures on its square. Pinned attackers and defenders
 *   cannot participate; every attacker is considered, rather than treating any defender as sufficient.
 *   If X stands on the played move's destination,
 *   the value just captured is subtracted (so even trades are not flagged).
 *   Evidence: when a refutation is given, one of the opponent's first 3 refutation moves must capture on X.
 */
export function detectHangingPiece(ctx: Ctx): Finding | null {
  const b = ctx.after.board;
  for (const s of b[ctx.mover]) {
    const role = b.getRole(s)!;
    if (role === 'king' || VALUE[role] < 3) continue;
    const atk = attackersOf(b, s, ctx.opp);
    if (atk.isEmpty()) continue;
    let loss = legalExchangeGain(ctx.after, s);
    if (s === ctx.played.to) loss -= ctx.capturedValue;
    if (loss < 2) continue;
    if (ctx.refMoves.length > 0 && !refutationCapturesOn(ctx, [s])) continue;
    return { code: 'HANGING_PIECE', squares: [sq(s)], note: `${role} on ${sq(s)} can be won` };
  }
  return null;
}

/** Material won by the side to move in a sequence of legal captures on one square.
 * Stopping is always permitted: this is conservative evidence of a material threat, not a forced-line solver.
 * Each capture removes a piece, so the search terminates; memoization shares move-order transpositions.
 */
function legalExchangeGain(pos: Position, target: Square, memo = new Map<string, number>()): number {
  const victim = pos.board.get(target);
  if (!victim || victim.role === 'king' || victim.color === pos.turn) return 0;
  const key = makeFen(pos.toSetup()).split(' ').slice(0, 4).join(' ');
  const cached = memo.get(key); if (cached !== undefined) return cached;
  let best = 0;
  for (const from of attackersOf(pos.board, target, pos.turn)) {
    if (!pos.dests(from).has(target)) continue;
    const promotes = pos.board.getRole(from) === 'pawn' && (squareRank(target) === 0 || squareRank(target) === 7);
    for (const promotion of promotes ? ['queen', 'rook', 'bishop', 'knight'] as const : [undefined]) {
      const next = pos.clone(); next.play({ from, to: target, ...(promotion ? { promotion } : {}) });
      const promotionGain = promotion ? VALUE[promotion] - VALUE.pawn : 0;
      best = Math.max(best, VALUE[victim.role] + promotionGain - legalExchangeGain(next, target, memo));
    }
  }
  memo.set(key, best); return best;
}

/**
 * FORK — one of the opponent's first 2 refutation moves lands a piece F that, in the resulting position,
 *   attacks >= 2 mover targets. A target is: the king; or a piece worth more than F; or an undefended
 *   piece worth >= 3. Not flagged if the mover's very next refutation reply captures F.
 */
export function detectFork(ctx: Ctx): Finding | null {
  for (const i of attackerPlies(ctx, 2)) {
    const m = ctx.refMoves[i]!;
    const pos = ctx.refPos[i + 1]!;
    const b = pos.board;
    const f = b.get(m.to);
    if (!f) continue;
    const targets: Square[] = [];
    for (const t of pieceAttacks(b, m.to).intersect(b[ctx.mover])) {
      const r = b.getRole(t)!;
      if (r === 'king' || VALUE[r] > VALUE[f.role] || (VALUE[r] >= 3 && attackersOf(b, t, ctx.mover).isEmpty())) targets.push(t);
    }
    if (targets.length < 2) continue;
    const reply = ctx.refMoves[i + 1];
    if (reply && reply.to === m.to) continue;
    return { code: 'FORK', squares: [sq(m.to), ...targets.map(sq)], note: `${f.role} on ${sq(m.to)} attacks ${targets.length} targets` };
  }
  return null;
}

interface LineTactic { kind: 'PIN' | 'SKEWER'; slider: Square; front: Square; back: Square; }

/**
 * Line tactics of `by` against `victim` (used by PIN and SKEWER):
 *   slider S (B/R/Q of `by`) aligned with a victim piece Q (not a pawn) along a line S can move on,
 *   with exactly one piece P between them and P belonging to the victim.
 *   PIN    if P is not the king and (Q is the king, or value(Q) > value(P) and (value(Q) > value(S) or Q undefended)).
 *   SKEWER if (P is the king or value(P) > value(Q)), Q is not the king, value(Q) >= 3 and
 *          (value(Q) > value(S) or Q undefended).
 */
export function lineTactics(board: Board, by: Color, victim: Color): LineTactic[] {
  const out: LineTactic[] = [];
  for (const s of board[by]) {
    const sr = board.getRole(s);
    if (!isSlider(sr)) continue;
    for (const q of board[victim]) {
      const qr = board.getRole(q)!;
      if (qr === 'pawn' || !slidesAlong(sr!, s, q)) continue;
      const blockers = between(s, q).intersect(board.occupied);
      const p = blockers.singleSquare();
      if (p === undefined || !board[victim].has(p)) continue;
      const pr = board.getRole(p)!;
      const qUndef = attackersOf(board, q, victim).isEmpty();
      if (pr !== 'king' && (qr === 'king' || (VALUE[qr] > VALUE[pr] && (VALUE[qr] > VALUE[sr!] || qUndef)))) {
        out.push({ kind: 'PIN', slider: s, front: p, back: q });
      } else if ((pr === 'king' || VALUE[pr] > VALUE[qr]) && qr !== 'king' && VALUE[qr] >= 3 && (VALUE[qr] > VALUE[sr!] || qUndef)) {
        out.push({ kind: 'SKEWER', slider: s, front: p, back: q });
      }
    }
  }
  return out;
}
const tacticKey = (t: LineTactic) => `${t.kind}:${t.slider}:${t.front}:${t.back}`;

/**
 * PIN — (a) one of the opponent's first 2 refutation moves creates a pin (lineTactics) whose pinner is the
 *   moved piece; or (b) fenAfter contains a pin against the mover that did not exist in fenBefore AND one of
 *   the opponent's first 2 refutation moves attacks or captures the pinned piece.
 */
export function detectPin(ctx: Ctx): Finding | null {
  for (const i of attackerPlies(ctx, 2)) {
    const m = ctx.refMoves[i]!;
    const t = lineTactics(ctx.refPos[i + 1]!.board, ctx.opp, ctx.mover).find((x) => x.kind === 'PIN' && x.slider === m.to);
    if (t) return { code: 'PIN', squares: [sq(t.slider), sq(t.front), sq(t.back)], note: `piece on ${sq(t.front)} is pinned` };
  }
  const old = new Set(lineTactics(ctx.before.board, ctx.opp, ctx.mover).map(tacticKey));
  for (const t of lineTactics(ctx.after.board, ctx.opp, ctx.mover)) {
    if (t.kind !== 'PIN' || old.has(tacticKey(t))) continue;
    for (const i of attackerPlies(ctx, 2)) {
      const m = ctx.refMoves[i]!;
      if (m.to === t.front || pieceAttacks(ctx.refPos[i + 1]!.board, m.to).has(t.front)) {
        return { code: 'PIN', squares: [sq(t.slider), sq(t.front), sq(t.back)], note: `piece on ${sq(t.front)} is pinned` };
      }
    }
  }
  return null;
}

/** SKEWER — one of the opponent's first 2 refutation moves creates a skewer (lineTactics) with the moved piece. */
export function detectSkewer(ctx: Ctx): Finding | null {
  for (const i of attackerPlies(ctx, 2)) {
    const m = ctx.refMoves[i]!;
    const t = lineTactics(ctx.refPos[i + 1]!.board, ctx.opp, ctx.mover).find((x) => x.kind === 'SKEWER' && x.slider === m.to);
    if (t) return { code: 'SKEWER', squares: [sq(t.slider), sq(t.front), sq(t.back)], note: `skewer through ${sq(t.front)}` };
  }
  return null;
}

/**
 * DISCOVERED_ATTACK — one of the opponent's first 2 refutation moves goes from square f, and afterwards a
 *   DIFFERENT opponent slider S attacks a mover target T that S did not attack before, with f lying between
 *   S and T. Target = king, or a piece worth more than S, or an undefended piece worth >= 3.
 */
export function detectDiscoveredAttack(ctx: Ctx): Finding | null {
  for (const i of attackerPlies(ctx, 2)) {
    const m = ctx.refMoves[i]!;
    const pre = ctx.refPos[i]!.board;
    const post = ctx.refPos[i + 1]!.board;
    for (const s of post[ctx.opp]) {
      const sr = post.getRole(s);
      if (s === m.to || !isSlider(sr)) continue;
      for (const t of pieceAttacks(post, s).intersect(post[ctx.mover])) {
        if (!between(s, t).has(m.from) || pieceAttacks(pre, s).has(t)) continue;
        const tr = post.getRole(t)!;
        if (tr === 'king' || VALUE[tr] > VALUE[sr!] || (VALUE[tr] >= 3 && attackersOf(post, t, ctx.mover).isEmpty())) {
          return { code: 'DISCOVERED_ATTACK', squares: [sq(m.from), sq(s), sq(t)], note: `moving from ${sq(m.from)} uncovers an attack on ${sq(t)}` };
        }
      }
    }
  }
  return null;
}

/**
 * BACK_RANK_WEAKNESS — in fenAfter the mover's king is on its back rank and has no flight square on the
 *   next rank (each is occupied by its own piece or attacked by the opponent), AND within the first 6
 *   refutation plies an opponent rook or queen lands on the mover's back rank giving check.
 */
export function detectBackRank(ctx: Ctx): Finding | null {
  const b = ctx.after.board;
  const k = b.kingOf(ctx.mover);
  if (k === undefined || relRank(ctx.mover, k) !== 0) return null;
  const nextRank = SquareSet.fromRank(ctx.mover === 'white' ? 1 : 6);
  for (const f of kingAttacks(k).intersect(nextRank)) {
    if (b[ctx.mover].has(f)) continue;
    if (attackersOf(b, f, ctx.opp, b.occupied.without(k)).isEmpty()) return null;
  }
  const backRank = SquareSet.fromRank(ctx.mover === 'white' ? 0 : 7);
  for (let i = 0; i < Math.min(6, ctx.refMoves.length); i += 2) {
    const m = ctx.refMoves[i]!;
    const p = ctx.refPos[i + 1]!;
    const r = p.board.getRole(m.to);
    if ((r === 'rook' || r === 'queen') && backRank.has(m.to) && p.isCheck()) {
      return { code: 'BACK_RANK_WEAKNESS', squares: [sq(k), sq(m.to)], note: 'king trapped on its back rank' };
    }
  }
  return null;
}

/**
 * OVERLOADED_DEFENDER — in fenAfter a mover piece D (not the king) is the ONLY defender of >= 2 mover
 *   pieces worth >= 3 that the opponent attacks, AND one of the opponent's first 3 refutation moves
 *   captures on one of those pieces or on D.
 */
export function detectOverloaded(ctx: Ctx): Finding | null {
  const b = ctx.after.board;
  for (const d of b[ctx.mover]) {
    if (b.getRole(d) === 'king') continue;
    const duties: Square[] = [];
    for (const t of b[ctx.mover]) {
      const tr = b.getRole(t)!;
      if (t === d || tr === 'king' || VALUE[tr] < 3) continue;
      if (attackersOf(b, t, ctx.opp).isEmpty()) continue;
      const def = attackersOf(b, t, ctx.mover);
      if (def.singleSquare() === d) duties.push(t);
    }
    if (duties.length >= 2 && refutationCapturesOn(ctx, [...duties, d])) {
      return { code: 'OVERLOADED_DEFENDER', squares: [sq(d), ...duties.map(sq)], note: `${sq(d)} guards too much` };
    }
  }
  return null;
}

/** All legal moves, including every promotion: a rook or knight can be the only useful choice. */
function legalMoves(pos: Position): NormalMove[] {
  const out: NormalMove[] = [];
  for (const [from, dests] of pos.allDests()) {
    for (const to of dests) {
      const promo = pos.board.getRole(from) === 'pawn' && (squareRank(to) === 0 || squareRank(to) === 7);
      if (promo) for (const promotion of ['queen', 'rook', 'bishop', 'knight'] as const) out.push({ from, to, promotion });
      else out.push({ from, to });
    }
  }
  return out;
}

/** Legal mate-in-one moves for the side to move. */
export function mateInOneMoves(pos: Position): NormalMove[] {
  return legalMoves(pos).filter((m) => { const p = pos.clone(); p.play(m); return p.isCheckmate(); });
}

/**
 * MATE_THREAT — after the played move the opponent has a forced mate: (a) a legal mate in one exists in
 *   fenAfter; or (b) playing the refutation line ends in checkmate; or (c) the engine reports mate for
 *   the opponent (refutationMate > 0).
 */
export function detectMateThreat(ctx: Ctx): Finding | null {
  const k = ctx.after.board.kingOf(ctx.mover);
  const ksq = k === undefined ? [] : [sq(k)];
  const m1 = mateInOneMoves(ctx.after);
  if (m1.length) return { code: 'MATE_THREAT', squares: [...ksq, sq(m1[0]!.to)], note: 'mate in one is possible' };
  const last = ctx.refPos[ctx.refPos.length - 1]!;
  if (ctx.refMoves.length && last.isCheckmate()) return { code: 'MATE_THREAT', squares: ksq, note: 'refutation ends in mate' };
  if (ctx.refutationMate !== null && ctx.refutationMate > 0) return { code: 'MATE_THREAT', squares: ksq, note: `forced mate in ${ctx.refutationMate}` };
  return null;
}

// ------------------------------------------------------------------ positional detectors (before vs after)
function pawnsOf(board: Board, c: Color): SquareSet { return board.pieces(c, 'pawn'); }
function filesWithPawns(board: Board, c: Color): Set<number> {
  const f = new Set<number>(); for (const s of pawnsOf(board, c)) f.add(squareFile(s)); return f;
}

/** Isolated pawn: no pawn of the same colour on either adjacent file. */
export function isolatedPawns(board: Board, c: Color): Square[] {
  const files = filesWithPawns(board, c);
  return [...pawnsOf(board, c)].filter((s) => !files.has(squareFile(s) - 1) && !files.has(squareFile(s) + 1));
}

/**
 * Backward pawn: not isolated; every own pawn on an adjacent file is further advanced (none level or
 * behind that could ever support it); and its stop square (one step forward) is attacked by an enemy pawn.
 */
export function backwardPawns(board: Board, c: Color): Square[] {
  const own = pawnsOf(board, c);
  const enemy = pawnsOf(board, opposite(c));
  const out: Square[] = [];
  for (const p of own) {
    const f = squareFile(p), rr = relRank(c, p);
    const neighbours = [...own].filter((o) => Math.abs(squareFile(o) - f) === 1);
    if (!neighbours.length || neighbours.some((o) => relRank(c, o) <= rr)) continue;
    const stop = c === 'white' ? p + 8 : p - 8;
    if (stop < 0 || stop > 63) continue;
    if (!pawnAttacks(c, stop).intersect(enemy).isEmpty()) out.push(p);
  }
  return out;
}

/** Shelter score: per file around the king, own pawn one rank ahead = 2, two ranks ahead = 1 (max per file). */
function shelterScore(board: Board, c: Color, k: Square): number {
  let score = 0;
  const kf = squareFile(k), kr = relRank(c, k);
  for (let f = kf - 1; f <= kf + 1; f++) {
    if (f < 0 || f > 7) continue;
    let best = 0;
    for (const p of pawnsOf(board, c)) {
      if (squareFile(p) !== f) continue;
      if (relRank(c, p) === kr + 1) best = Math.max(best, 2);
      else if (relRank(c, p) === kr + 2) best = Math.max(best, 1);
    }
    score += best;
  }
  return score;
}

const heavy = (board: Board, c: Color) => board.pieces(c, 'rook').union(board.pieces(c, 'queen'));
const fileOpen = (board: Board, f: number) => board.pawn.intersect(SquareSet.fromFile(f)).isEmpty();
const heavyOnFile = (board: Board, c: Color, f: number) => !heavy(board, c).intersect(SquareSet.fromFile(f)).isEmpty();
function heavyReachesFile(board: Board, c: Color, f: number): boolean {
  for (const s of heavy(board, c)) {
    if (squareFile(s) === f || rookAttacks(s, board.occupied).intersects(SquareSet.fromFile(f))) return true;
  }
  return false;
}

/** Counts only pawns that have left their starting rank (unmoved pawns rarely hem a bishop in). */
function badBishopColour(board: Board, c: Color, light: boolean): boolean {
  const lightSq = SquareSet.lightSquares();
  let same = 0, other = 0;
  for (const p of pawnsOf(board, c)) {
    if (relRank(c, p) < 2) continue;
    if (lightSq.has(p) === light) same++; else other++;
  }
  return same >= 3 && same >= other + 2;
}

/** Outpost squares for `forColor` inside the opponent's half (see OUTPOST_GIVEN). */
export function outpostSquares(board: Board, forColor: Color): Square[] {
  const against = opposite(forColor);
  const out: Square[] = [];
  for (let s = 0; s < 64; s++) {
    const f = squareFile(s);
    const rr = relRank(forColor, s);
    if (f < 1 || f > 6 || rr < 3 || rr > 5) continue;
    if (board.pieces(forColor, 'pawn').has(s)) continue;
    if (pawnAttacks(against, s).intersect(board.pieces(forColor, 'pawn')).isEmpty()) continue;
    const myRank = relRank(against, s);
    const canChallenge = [...board.pieces(against, 'pawn')].some((p) => Math.abs(squareFile(p) - f) === 1 && relRank(against, p) < myRank);
    if (!canChallenge) out.push(s);
  }
  return out;
}

const HOME_MINORS: Record<Color, Array<[Square, Role]>> = {
  white: [[1, 'knight'], [6, 'knight'], [2, 'bishop'], [5, 'bishop']],
  black: [[57, 'knight'], [62, 'knight'], [58, 'bishop'], [61, 'bishop']],
};

function isCastle(ctx: Ctx): boolean { return ctx.playedRole === 'king' && castlingSide(ctx.before, ctx.played) !== undefined; }

/**
 * Positional laws, each comparing fenBefore and fenAfter from the mover's side:
 *  ISOLATED_PAWN_CREATED  — mover's isolated-pawn count increases.
 *  BACKWARD_PAWN_CREATED  — mover's backward-pawn count increases (definition in backwardPawns).
 *  KING_SHELTER_WEAKENED  — mover's king is on its first two ranks and not on the d/e files, the opponent
 *                           still has a queen, the played move is a pawn move starting in the shelter zone
 *                           (king file ±1, one or two ranks ahead of the king) and the shelter score drops.
 *  OPEN_FILE_SURRENDERED  — after the move some file f is open (no pawns), the mover has no rook/queen on f,
 *                           and the opponent has a rook/queen on f (or can slide onto f while the mover can't);
 *                           before the move the mover had a rook/queen on f or f was not open.
 *  BAD_BISHOP             — the mover owns a bishop of a square colour on which, after the move but not
 *                           before, it has >= 3 ADVANCED own pawns (off their starting rank) and at least 2
 *                           more advanced pawns there than on the other colour.
 *  CASTLING_RIGHTS_LOST   — mover loses at least one castling right with a move that is not castling.
 *  PIECE_UNDEVELOPED      — fullmove <= 15, mover still has >= 2 minor pieces on their home squares, and the
 *                           move is a non-capturing, non-developing move: queen, rook, non-castling king move,
 *                           an a/b/g/h-pawn move, or a minor piece that already left home moving again.
 *  OUTPOST_GIVEN          — a mover pawn move creates a new outpost for the opponent: a square on files b–g,
 *                           ranks 4–6 from the opponent's side, defended by an opponent pawn, which no mover
 *                           pawn on an adjacent file can ever attack; the opponent must own a knight or bishop.
 */
function positionalFindings(ctx: Ctx): Finding[] {
  const out: Finding[] = [];
  const B = ctx.before.board, A = ctx.after.board, me = ctx.mover;
  const pawnMove = ctx.playedRole === 'pawn';

  // OUTPOST_GIVEN
  if (pawnMove && !A.pieces(ctx.opp, 'knight').union(A.pieces(ctx.opp, 'bishop')).isEmpty()) {
    const old = new Set(outpostSquares(B, ctx.opp));
    const fresh = outpostSquares(A, ctx.opp).filter((s) => !old.has(s));
    if (fresh.length) out.push({ code: 'OUTPOST_GIVEN', squares: fresh.slice(0, 2).map(sq), note: 'new outpost for the opponent' });
  }
  // ISOLATED_PAWN_CREATED
  const isoA = isolatedPawns(A, me), isoB = isolatedPawns(B, me);
  if (isoA.length > isoB.length) {
    const oldSet = new Set(isoB);
    out.push({ code: 'ISOLATED_PAWN_CREATED', squares: isoA.filter((s) => !oldSet.has(s)).map(sq), note: 'isolated pawn created' });
  }
  // BACKWARD_PAWN_CREATED
  const bwA = backwardPawns(A, me), bwB = backwardPawns(B, me);
  if (bwA.length > bwB.length) {
    const oldSet = new Set(bwB);
    out.push({ code: 'BACKWARD_PAWN_CREATED', squares: bwA.filter((s) => !oldSet.has(s)).map(sq), note: 'backward pawn created' });
  }
  // KING_SHELTER_WEAKENED
  const k = B.kingOf(me);
  if (pawnMove && k !== undefined && relRank(me, k) <= 1 && ![3, 4].includes(squareFile(k)) && !A.pieces(ctx.opp, 'queen').isEmpty()) {
    const df = Math.abs(squareFile(ctx.played.from) - squareFile(k));
    const dr = relRank(me, ctx.played.from) - relRank(me, k);
    if (df <= 1 && (dr === 1 || dr === 2) && shelterScore(A, me, k) < shelterScore(B, me, k)) {
      out.push({ code: 'KING_SHELTER_WEAKENED', squares: [sq(k), sq(ctx.played.from)], note: 'pawn shield in front of the king moved' });
    }
  }
  // OPEN_FILE_SURRENDERED
  for (let f = 0; f < 8; f++) {
    if (!fileOpen(A, f) || heavyOnFile(A, me, f)) continue;
    const oppThere = heavyOnFile(A, ctx.opp, f) || (heavyReachesFile(A, ctx.opp, f) && !heavyReachesFile(A, me, f));
    const hadIt = (fileOpen(B, f) && heavyOnFile(B, me, f)) || !fileOpen(B, f);
    if (oppThere && hadIt) {
      out.push({ code: 'OPEN_FILE_SURRENDERED', squares: [sq(f + (me === 'white' ? 0 : 56))], note: `open ${'abcdefgh'[f]}-file handed over` });
      break;
    }
  }
  // BAD_BISHOP
  for (const light of [true, false]) {
    const hasBishop = [...A.pieces(me, 'bishop')].some((s) => SquareSet.lightSquares().has(s) === light);
    if (hasBishop && badBishopColour(A, me, light) && !badBishopColour(B, me, light)) {
      const bs = [...A.pieces(me, 'bishop')].find((s) => SquareSet.lightSquares().has(s) === light)!;
      out.push({ code: 'BAD_BISHOP', squares: [sq(bs)], note: 'own pawns now block this bishop' });
    }
  }
  // CASTLING_RIGHTS_LOST
  const rb = ctx.before.castles.castlingRights.intersect(SquareSet.backrank(me)).size();
  const ra = ctx.after.castles.castlingRights.intersect(SquareSet.backrank(me)).size();
  if (ra < rb && !isCastle(ctx)) out.push({ code: 'CASTLING_RIGHTS_LOST', squares: k !== undefined ? [sq(k)] : [], note: 'castling right lost' });
  // PIECE_UNDEVELOPED
  if (ctx.before.fullmoves <= 15 && ctx.capturedValue === 0) {
    const home = HOME_MINORS[me].filter(([s, r]) => B.getRole(s) === r && B.getColor(s) === me);
    if (home.length >= 2) {
      const r = ctx.playedRole;
      const fromHome = HOME_MINORS[me].some(([s, hr]) => s === ctx.played.from && hr === r);
      const nonDeveloping = r === 'queen' || r === 'rook' || (r === 'king' && !isCastle(ctx))
        || (r === 'pawn' && [0, 1, 6, 7].includes(squareFile(ctx.played.from)))
        || ((r === 'knight' || r === 'bishop') && !fromHome);
      if (nonDeveloping) out.push({ code: 'PIECE_UNDEVELOPED', squares: home.map(([s]) => sq(s)), note: 'pieces still at home' });
    }
  }
  return out;
}

const TACTICAL_DETECTORS: Array<(c: Ctx) => Finding | null> = [
  detectMateThreat, detectBackRank, detectFork, detectPin, detectSkewer, detectDiscoveredAttack, detectOverloaded, detectHangingPiece,
];

/**
 * Runs every detector. Motifs are reported in a fixed priority order (mate threat and back rank first,
 * then fork, pin, skewer, discovered attack, overloaded defender, hanging piece), so the first motif is
 * the most forcing explanation. Laws follow POSITIONAL_LAWS order.
 */
export function extractFeatures(input: FeatureInput): FeatureReport {
  const ctx = buildCtx(input);
  const findings: Finding[] = [];
  for (const d of TACTICAL_DETECTORS) { const f = d(ctx); if (f) findings.push(f); }
  const laws = positionalFindings(ctx);
  findings.push(...laws);
  const tacticalMotifs = findings.map((f) => f.code).filter((c): c is TacticalMotif => (TACTICAL_MOTIFS as readonly string[]).includes(c));
  const positionalLaws = POSITIONAL_LAWS.filter((l) => laws.some((f) => f.code === l));
  const highlightedSquares = [...new Set(findings.flatMap((f) => f.squares))].slice(0, 8);
  return { tacticalMotifs, positionalLaws, highlightedSquares, findings, fenAfter: makeFen(ctx.after.toSetup()) };
}

/** Structural degradation flags for one move (BRD §3.5 step 2). */
export function structuralFlags(fenBefore: string, playedUci: string): PositionalLaw[] {
  const ctx = buildCtx({ fenBefore, playedUci });
  return positionalFindings(ctx).map((f) => f.code as PositionalLaw).filter((c) => STRUCTURAL_LAWS.includes(c));
}

/** Test/diagnostic hook: build the detector context. */
export const _internal = { buildCtx };
export type DetectorContext = Ctx;
