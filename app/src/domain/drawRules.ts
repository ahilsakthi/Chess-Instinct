// Draw / game-end rules (BRD FR-END-05, M1 draw-rule suite) + small chessops helpers shared by
// the ENGINE workstream (complexityIndex, orchestrator). Pure functions; no platform imports.
//
// Rules implemented (FIDE Laws of Chess, 2023):
//   automatic: CHECKMATE (5.1.1 — takes precedence over everything, incl. 9.6.2),
//              STALEMATE (5.2.1), INSUFFICIENT_MATERIAL (dead position basics, 5.2.2),
//              FIVEFOLD repetition (9.6.1), SEVENTY_FIVE_MOVE (9.6.2, halfmove clock >= 150)
//   claimable: THREEFOLD repetition (9.2), FIFTY_MOVE (9.3, halfmove clock >= 100)
// When an automatic end applies, `claimable` is returned empty (the game is already over).
//
// Position identity for repetition (FIDE 9.2.3): same pieces on the same squares, same side to
// move, same castling rights, same en-passant possibility. The key is therefore built from the
// chessops-normalised FEN: castling rights are dropped when king/rook are not on their home
// squares, and the e.p. square is kept ONLY when an e.p. capture is actually legal.
import { Chess, type Position } from 'chessops/chess';
import { makeFen, parseFen } from 'chessops/fen';
import { makeSquare, parseUci, squareFile, squareRank } from 'chessops/util';
import type { NormalMove } from 'chessops/types';
import type { AutomaticEnd, ClaimableDraw, DrawState, EvaluateDrawState } from '../shared/ports';

// ------------------------------------------------------------------ chessops helpers

/** Parses a FEN into a chessops position; throws on invalid FEN / illegal setup. */
export function positionFromFen(fen: string): Chess {
  const setup = parseFen(fen.trim());
  if (setup.isErr) throw new Error(`invalid FEN: ${fen} (${setup.error.message})`);
  const pos = Chess.fromSetup(setup.value);
  if (pos.isErr) throw new Error(`illegal position: ${fen} (${pos.error.message})`);
  return pos.value;
}

/** Normalised full FEN of a chessops position. */
export function fenOf(pos: Position): string {
  return makeFen(pos.toSetup());
}

const MAX_POSITION_KEY_CACHE = 2048;
const positionKeyCache = new Map<string, string>();

/** Repetition key: board + side to move + effective castling rights + legal e.p. square. */
export function positionKey(fen: string): string {
  const cached = positionKeyCache.get(fen);
  if (cached !== undefined) return cached;
  const key = keyOf(positionFromFen(fen));
  if (positionKeyCache.size >= MAX_POSITION_KEY_CACHE) {
    const oldest = positionKeyCache.keys().next().value;
    if (oldest !== undefined) positionKeyCache.delete(oldest);
  }
  positionKeyCache.set(fen, key);
  return key;
}

export function keyOf(pos: Position): string {
  return makeFen(pos.toSetup()).split(' ').slice(0, 4).join(' ');
}

/** All legal moves in standard UCI (castling as e1g1, promotions expanded to q/r/b/n). */
export function legalUcis(pos: Position): string[] {
  const out: string[] = [];
  const ctx = pos.ctx();
  for (const [from, dests] of pos.allDests(ctx)) {
    const piece = pos.board.get(from);
    for (const to of dests) {
      if (piece?.role === 'king' && pos.board[pos.turn].has(to) && pos.board.rook.has(to)) {
        // chessops encodes castling as king-takes-own-rook; convert to standard UCI.
        const kingTo = squareFile(to) > squareFile(from) ? from + 2 : from - 2;
        out.push(makeSquare(from) + makeSquare(kingTo));
        continue;
      }
      const promo = piece?.role === 'pawn' && (squareRank(to) === 7 || squareRank(to) === 0);
      if (promo) for (const p of ['q', 'r', 'b', 'n']) out.push(makeSquare(from) + makeSquare(to) + p);
      else out.push(makeSquare(from) + makeSquare(to));
    }
  }
  return out;
}

/** Parses + legality-checks a UCI move. Returns null if illegal. */
export function legalMove(pos: Position, uci: string): NormalMove | null {
  const m = parseUci(uci);
  if (!m || !('from' in m)) return null;
  return pos.isLegal(m) ? m : null;
}

/** Returns the FEN after playing `uci` on `fen`; throws if the move is illegal. */
export function playUci(fen: string, uci: string): string {
  const pos = positionFromFen(fen);
  const m = legalMove(pos, uci);
  if (!m) throw new Error(`illegal move ${uci} in ${fen}`);
  pos.play(m);
  return fenOf(pos);
}

// ------------------------------------------------------------------ dead position

/**
 * FIDE dead-position basics (no pawns, rooks or queens on the board):
 *   - K v K, K+minor v K (at most one minor piece in total), and
 *   - positions where all remaining minors are bishops standing on squares of one colour
 *     (covers K+B v K+B with same-coloured bishops).
 * K+N v K+N, K+NN v K, K+B v K+N, opposite-coloured bishops are NOT dead (mate is possible).
 */
export function isDeadPosition(pos: Position): boolean {
  const b = pos.board;
  if (b.pawn.nonEmpty() || b.rook.nonEmpty() || b.queen.nonEmpty()) return false;
  const minors = b.knight.size() + b.bishop.size();
  if (minors <= 1) return true;
  if (b.knight.nonEmpty()) return false;
  let light = 0, dark = 0;
  for (const sq of b.bishop) ((squareFile(sq) + squareRank(sq)) % 2 === 1 ? light++ : dark++);
  return light === 0 || dark === 0;
}

// ------------------------------------------------------------------ draw state

export const evaluateDrawState: EvaluateDrawState = (fens: string[]): DrawState => {
  if (fens.length === 0) throw new Error('evaluateDrawState: empty history');
  const pos = positionFromFen(fens[fens.length - 1]!);
  const ctx = pos.ctx();
  let automatic: AutomaticEnd | null = null;
  if (pos.isCheckmate(ctx)) automatic = 'CHECKMATE';
  else if (pos.isStalemate(ctx)) automatic = 'STALEMATE';
  else if (isDeadPosition(pos)) automatic = 'INSUFFICIENT_MATERIAL';

  const key = keyOf(pos);
  let reps = 1;
  for (let i = 0; i < fens.length - 1; i++) {
    if (positionKey(fens[i]!) === key) reps++;
  }

  if (!automatic && reps >= 5) automatic = 'FIVEFOLD';
  if (!automatic && pos.halfmoves >= 150) automatic = 'SEVENTY_FIVE_MOVE';
  if (automatic) return { automatic, claimable: [] };

  const claimable: ClaimableDraw[] = [];
  if (pos.halfmoves >= 100) claimable.push('FIFTY_MOVE');
  if (reps >= 3) claimable.push('THREEFOLD');
  return { automatic: null, claimable };
};

/**
 * FIDE 9.2.1.1: legal UCI moves from the current position that would cause a position
 * already seen at least twice in `fens` to appear for at least the third time.
 * Returns [] when an automatic game end already applies.
 */
export function threefoldClaimMoves(fens: string[]): string[] {
  if (fens.length === 0) throw new Error('threefoldClaimMoves: empty history');
  const pos = positionFromFen(fens[fens.length - 1]!);
  const ctx = pos.ctx();
  if (pos.isCheckmate(ctx) || pos.isStalemate(ctx) || isDeadPosition(pos) || pos.halfmoves >= 150) return [];
  const counts = new Map<string, number>();
  for (let i = 0; i < fens.length - 1; i++) {
    const k = positionKey(fens[i]!);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const curKey = keyOf(pos);
  const curReps = (counts.get(curKey) ?? 0) + 1;
  if (curReps >= 5) return [];
  counts.set(curKey, curReps);

  const out: string[] = [];
  for (const [from, dests] of pos.allDests(ctx)) {
    const piece = pos.board.get(from);
    for (const to of dests) {
      if (piece?.role === 'king' && pos.board[pos.turn].has(to) && pos.board.rook.has(to)) {
        const after = pos.clone();
        after.play({ from, to });
        if ((counts.get(keyOf(after)) ?? 0) >= 2) {
          const kingTo = squareFile(to) > squareFile(from) ? from + 2 : from - 2;
          out.push(makeSquare(from) + makeSquare(kingTo));
        }
        continue;
      }
      const promo = piece?.role === 'pawn' && (squareRank(to) === 7 || squareRank(to) === 0);
      if (promo) {
        // Pawn moves never repeat a prior board with the same pawn structure, so skip cloning for promotions.
        continue;
      }
      const after = pos.clone();
      after.play({ from, to });
      if ((counts.get(keyOf(after)) ?? 0) >= 2) out.push(makeSquare(from) + makeSquare(to));
    }
  }
  return out;
}

/** Draw state including FIDE 9.2.1.1 ("about to appear") threefold claims. */
export function evaluateDrawStateWithIntent(fens: string[]): DrawState & { threefoldMoves: string[] } {
  const base = evaluateDrawState(fens);
  if (base.automatic) return { ...base, threefoldMoves: [] };
  const threefoldMoves = threefoldClaimMoves(fens);
  if (threefoldMoves.length > 0 && !base.claimable.includes('THREEFOLD')) {
    return { automatic: null, claimable: [...base.claimable, 'THREEFOLD'], threefoldMoves };
  }
  return { ...base, threefoldMoves };
}

/** True when the state is any kind of draw (automatic non-mate end, or claimable). */
export function isDrawish(state: DrawState): boolean {
  return (state.automatic !== null && state.automatic !== 'CHECKMATE') || state.claimable.length > 0;
}
