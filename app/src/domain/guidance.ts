// What a learner is told under the board: one state line about whose turn it is, and one watch line about the
// thing most worth noticing in this position. Both are short, plain sentences a ten-year-old can act on, and a
// watch line is only ever shown when it is true of the position in front of them.
import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import type { Color as Side, Role } from 'chessops/types';

type Me = 'WHITE' | 'BLACK';
const VALUE: Record<Role, number> = { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 0 };
const ROLES: Role[] = ['queen', 'rook', 'bishop', 'knight', 'pawn'];

const mine = (me: Me): Side => (me === 'WHITE' ? 'white' : 'black');
const theirs = (me: Me): Side => (me === 'WHITE' ? 'black' : 'white');

function position(fen: string) {
  const parsed = parseFen(fen).unwrap();
  return { setup: parsed, pos: Chess.fromSetup(parsed).unwrap() };
}

/** Material balance for `me`, in pawns, from the pieces on the board. */
export function material(fen: string, me: Me): number {
  const { pos } = position(fen);
  let score = 0;
  for (const role of ROLES) score += (pos.board.pieces(mine(me), role).size() - pos.board.pieces(theirs(me), role).size()) * VALUE[role];
  return score;
}

/** The watch line: the first thing that is true and worth saying, or null when nothing stands out. */
export function watchLine(fen: string, me: Me): string | null {
  const { pos, setup } = position(fen);
  const my = mine(me); const them = theirs(me);
  if (pos.turn !== my || pos.isCheck() || pos.isEnd()) return null;
  const theirBareKing = pos.board[them].diff(pos.board.king).isEmpty();
  if ((pos.board.pieces(my, 'queen').nonEmpty() || pos.board.pieces(my, 'rook').nonEmpty()) && theirBareKing) {
    return 'Push their king to the edge. Avoid stalemate: leave a legal move unless it is checkmate.';
  }
  // Legal destinations exclude pinned attackers. The flipped position is a threat probe, never a played move.
  setup.turn = them; setup.epSquare = undefined;
  const opponent = Chess.fromSetup(setup);
  if (opponent.isOk) for (const role of ['queen', 'rook', 'bishop', 'knight'] as const) {
    for (const target of pos.board.pieces(my, role)) {
      if ([...opponent.value.allDests()].some(([, dests]) => dests.has(target))) return `Your ${role} is being attacked. Check whether it can be taken.`;
    }
  }
  for (const [, dests] of pos.allDests()) for (const target of dests) {
    const piece = pos.board.get(target);
    if (piece?.color === them && piece.role !== 'king' && piece.role !== 'pawn') return `You can capture their ${piece.role}. Check the reply first.`;
  }
  const balance = material(fen, me);
  if (balance >= 5) return 'You have more material. Keep your king safe.';
  if (balance <= -5) return 'You have less material. Look for checks and chances.';
  return null;
}

/** The state line: whose move it is, in words, plus the one situation that changes what to do. */
export function stateLine(i: { fen: string; playerColor: Me; thinking: boolean; firstMove?: boolean; msLeft?: number | null; over?: 'won' | 'lost' | 'drawn' | null }): string {
  if (i.over === 'won') return 'You won.';
  if (i.over === 'lost') return 'You lost this game. Try again.';
  if (i.over === 'drawn') return 'It is a draw.';
  if (i.thinking) return 'They are thinking…';
  if (i.firstMove) return i.playerColor === 'WHITE' ? 'You go first. Move a pawn or a knight.' : 'They moved first. Now it is your turn.';
  const { pos } = position(i.fen);
  if (pos.isCheck()) return 'Your king is in check. You must block, move it, or take the piece.';
  if (i.msLeft !== null && i.msLeft !== undefined && i.msLeft <= 10_000) return '10 seconds left. Move something safe.';
  return 'Your move.';
}

/** The goal line for an endgame drill: what winning looks like here, in one sentence. */
export function endgameGoal(fen: string, me: Me, verifiedGoal?: 'WIN' | 'DRAW'): string {
  const { pos } = position(fen);
  const my = mine(me); const them = theirs(me);
  const theirBareKing = pos.board[them].diff(pos.board.king).isEmpty();
  if (pos.isCheckmate()) return 'The game ends in checkmate.';
  if (pos.isStalemate() || pos.isInsufficientMaterial()) return 'This position is a draw.';
  if (verifiedGoal === 'WIN') return 'Try to win this position.';
  if (verifiedGoal === 'DRAW') return 'Keep the game drawn.';
  if (theirBareKing && pos.board.pieces(my, 'queen').nonEmpty()) return 'Use your queen and king to work toward checkmate.';
  if (theirBareKing && pos.board.pieces(my, 'rook').nonEmpty()) return 'Use your rook and king to work toward checkmate.';
  return 'Find the best move. Count the threats before you trade.';
}
