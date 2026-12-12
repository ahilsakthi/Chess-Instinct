import type { EnginePositionHistory } from '../shared/types';
import { fenOf, playUci, positionFromFen } from '../domain/drawRules';

/** A FEN cannot describe repetition. Replay and verify the committed prefix before giving it to an engine. */
export function uciPosition(fen: string, history?: EnginePositionHistory): { command: string; key?: string; fens: string[] } {
  if (typeof fen !== 'string' || /[\r\n]/.test(fen)) throw new Error('Invalid engine position.');
  if (!history) return { command: `position fen ${fen}`,fens: [fen] };
  if (typeof history.startingFen !== 'string' || /[\r\n]/.test(history.startingFen) || !Array.isArray(history.moves)) throw new Error('Invalid analysis history.');
  const startingFen = fenOf(positionFromFen(history.startingFen));
  let current = startingFen; const fens = [startingFen], moves: string[] = [];
  for (const uci of history.moves) {
    if (typeof uci !== 'string' || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) throw new Error('Invalid analysis history move.');
    try { current = playUci(current, uci); } catch { throw new Error('The analysis history contains an illegal move.'); }
    moves.push(uci); fens.push(current);
  }
  if (current !== fenOf(positionFromFen(fen))) throw new Error('The analysis history does not reach this position.');
  return { command: `position fen ${startingFen}${moves.length ? ` moves ${moves.join(' ')}` : ''}`,key: JSON.stringify([startingFen,moves]),fens };
}
