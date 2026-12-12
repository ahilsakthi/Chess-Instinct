import { CoachService } from '../../src/services/coachService';
import { playUci } from '../../src/domain/drawRules';
import { uciPosition } from '../../src/engine/uciPosition';
import type { AnalysisProvider } from '../../src/shared/ports';

const START = '7k/8/8/8/8/8/3Q4/K7 b - - 0 1';
const CYCLE = ['h8g8','a1b1','g8h8','b1a1'];
const moves = [...CYCLE,...CYCLE,...CYCLE,...CYCLE.slice(0,3)];
const before = moves.reduce((fen, uci) => playUci(fen, uci), START);

it('passes actual game history to UCI and refuses a mismatching or injected history', () => {
  const position = uciPosition(before, { startingFen: START,moves });
  expect(position.command).toBe(`position fen ${START} moves ${moves.join(' ')}`);
  expect(position.fens).toHaveLength(16);
  expect(() => uciPosition(START, { startingFen: START,moves: ['h8g8'] })).toThrow(/history/i);
  expect(() => uciPosition(START, { startingFen: START,moves: ['h8g8\nquit'] })).toThrow(/history/i);
});

it('grades a winning player repeating into automatic fivefold as a draw rather than a retained win', async () => {
  const requested: Array<{ fen: string; history?: { startingFen: string; moves: string[] } }> = [];
  const analysis: AnalysisProvider = { async analyse(fen, limits) {
    requested.push({ fen,history: limits.history });
    const white = fen.split(' ')[1] === 'w';
    return { fen,depth: 20,engine: 'STOCKFISH_WASM',lines: [{ cp: white ? 300 : -300,mate: null,depth:20,multipv:1,moves:[white ? 'd2d4' : 'h8g8'] }] };
  } };
  const result = await new CoachService({ analysis }).buildFactSheet({ fenBefore: before,playedUci: 'b1a1',moverColor: 'WHITE',history: { startingFen: START,moves } });
  expect(result.cpPlayed).toBe(0);
  expect(result.factSheet.error_tier).toBe('BLUNDER');
  expect(requested[0]?.history).toEqual({ startingFen: START,moves });
  expect(requested.some((r) => r.fen === playUci(before, 'b1a1'))).toBe(false);
});
