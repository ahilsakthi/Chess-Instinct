import { soundForPosition } from '../../src/components/board/moveSound';
import { START_FEN } from '../../src/ui/chess';
import { playUci } from '../../src/domain/drawRules';

test('move, capture, check and game-ending positions use distinct sound cues', () => {
  const e4 = playUci(START_FEN,'e2e4');
  expect(soundForPosition(START_FEN,e4)).toBe('move');
  const before = '4k3/p7/8/8/8/8/4r3/4K3 w - - 0 1';
  expect(soundForPosition(before,playUci(before,'e1e2'))).toBe('capture');
  const checking = '4k3/8/8/8/8/8/8/4K2R w - - 0 1';
  expect(soundForPosition(checking,playUci(checking,'h1h8'))).toBe('check');
  expect(soundForPosition('7k/8/5KQ1/8/8/8/8/8 w - - 0 1','7k/6Q1/5K2/8/8/8/8/8 b - - 1 1')).toBe('end');
});
