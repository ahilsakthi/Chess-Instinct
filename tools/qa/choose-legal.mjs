import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { makeSquare } from 'chessops/util';

/** @param {Chess} position */
function* moves(position) {
  for (const [from, squares] of position.allDests()) {
    for (const to of squares) {
      const promotes = position.board.pawn.has(from) && (to < 8 || to >= 56);
      yield promotes ? { from, to, promotion: 'queen' } : { from, to };
    }
  }
}

/**
 * Play a deliberately weak side to exercise the real engine and result screen
 * within the device test budget. No injected results or clicks on guessed pieces.
 * @param {string} fen
 * @returns {{from: string, to: string} | null} null for a terminal position
 */
export function chooseLegal(fen) {
  const position = Chess.fromSetup(parseFen(fen).unwrap()).unwrap();
  if (position.isEnd()) return null;
  const side = position.turn;
  const enemy = side === 'white' ? 'black' : 'white';
  let best = -Infinity;
  let selected = null;
  for (const move of moves(position)) {
    const { from, to } = move;
    const after = position.clone();
    after.play(move);
    // chessops represents castling as a king move onto its own rook.
    const castle = position.board[side].has(to);
    const target = castle ? after.board.kingOf(side) : to;
    const tap = { from: makeSquare(from), to: makeSquare(target) };
    const role = position.board.get(from).role;
    let score = 0;
    for (const reply of moves(after)) {
      const next = after.clone();
      next.play(reply);
      if (next.isCheckmate()) return tap;
      if (next.isCheck()) score += 12;
    }
    // Open the Fool's Mate diagonal, then walk the king towards the centre.
    if (role === 'pawn' && from === (side === 'white' ? 13 : 53) && Math.abs(to - from) === 8) score += 500;
    if (role === 'pawn' && from === (side === 'white' ? 14 : 54) && Math.abs(to - from) === 16) score += 400;
    if (role === 'king') score += castle ? -100 : 35;
    if (role === 'pawn') score += 15;
    if (after.kingAttackers(target, enemy, after.board.occupied).nonEmpty()) score += 20;
    if (position.board[enemy].has(to)) score -= 60;
    if (after.isCheck()) score -= 50;
    score += (side === 'white' ? 1 : -1) * (Math.floor(to / 8) - Math.floor(from / 8)) * 8;
    if (score > best) {
      selected = tap;
      best = score;
    }
  }
  return selected;
}
