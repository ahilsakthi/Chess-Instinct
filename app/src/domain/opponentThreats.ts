import { Chess } from 'chessops/chess';
import { makeSan } from 'chessops/san';
import type { NormalMove, Role } from 'chessops/types';
import { makeSquare, opposite, squareFile } from 'chessops/util';
import type { Color } from '../shared/types';
import { legalMove, legalUcis, positionFromFen } from './drawRules';

export interface ThreatMove {
  uci: string;
  san: string;
  capture: { role: Role; square: string } | null;
  check: 'CHECK' | 'MATE' | null;
}

export type OpponentThreatReport =
  | { basis: 'UNAVAILABLE'; moves: [] }
  | { basis: 'TURN' | 'IF_PASS' | 'IN_CHECK' | 'TERMINAL'; turn: Color; defender: Color; attacker: Color; moves: ThreatMove[] };

function captureOf(position: Chess, move: NormalMove): ThreatMove['capture'] {
  const enPassant = position.board.pawn.has(move.from) && move.to === position.epSquare
    && squareFile(move.from) !== squareFile(move.to) && !position.board.occupied.has(move.to);
  const square = enPassant ? move.to + (position.turn === 'white' ? -8 : 8) : move.to;
  const piece = position.board.get(square);
  return piece && piece.color !== position.turn && piece.role !== 'king' ? { role: piece.role, square: makeSquare(square) } : null;
}

function priority(move: ThreatMove): number {
  if (move.check === 'MATE') return 4;
  return (move.check === 'CHECK' ? 2 : 0) + Number(move.capture !== null);
}

/** Lists only immediate legal moves. A hypothetical pass expires the current side's en passant right. */
export function opponentThreats(fen: string, defender?: Color): OpponentThreatReport {
  let position: Chess;
  try { position = positionFromFen(fen); } catch { return { basis: 'UNAVAILABLE', moves: [] }; }

  const turn = position.turn === 'white' ? 'WHITE' : 'BLACK';
  const victim = defender ?? turn;
  const attacker = victim === 'WHITE' ? 'BLACK' : 'WHITE';
  const context = { turn, defender: victim, attacker } as const;
  if (position.isEnd() || position.halfmoves >= 150) return { ...context, basis: 'TERMINAL', moves: [] };

  const pass = turn === victim;
  if (pass) {
    if (position.isCheck()) return { ...context, basis: 'IN_CHECK', moves: [] };
    const hypothetical = Chess.fromSetup({ ...position.toSetup(), turn: opposite(position.turn), epSquare: undefined });
    if (hypothetical.isErr) return { basis: 'UNAVAILABLE', moves: [] };
    position = hypothetical.value;
  }

  const moves: ThreatMove[] = [];
  for (const uci of legalUcis(position)) {
    const move = legalMove(position, uci);
    if (!move) continue;
    const capture = captureOf(position, move);
    const san = makeSan(position, move);
    const check = san.endsWith('#') ? 'MATE' : san.endsWith('+') ? 'CHECK' : null;
    if (capture || check) moves.push({ uci, san, capture, check });
  }
  moves.sort((a, b) => priority(b) - priority(a));
  return { ...context, basis: pass ? 'IF_PASS' : 'TURN', moves };
}
