import { expect, it } from 'vitest';
import { extractResearchFeatures, pawnStructureSimilarity, positionSimilarity, sacrificeEvidence } from '../../src/domain/chessResearch';

it('computes actual pawn formations and never labels a pawn as isolated while a friendly neighbour exists', () => {
  const f = extractResearchFeatures('4k3/8/8/8/2P1P3/2P5/8/4K3 w - - 0 1');
  expect(f.themes.map((t) => t.id)).toContain('doubledPawns');
  expect(f.themes.find((t) => t.id === 'isolatedPawns')!.squares.sort()).toEqual(['c3','c4','e4']);
  const supported = extractResearchFeatures('4k3/8/8/8/2PP4/8/8/4K3 w - - 0 1');
  expect(supported.themes.some((t) => t.id === 'isolatedPawns')).toBe(false);
});

it('ranks identical legal positions and pawn structures highest, independent of counters', () => {
  const fen = '4k3/7p/8/8/8/8/P7/4K3 w - - 0 1';
  expect(positionSimilarity(fen, fen.replace('0 1','7 40'))).toBe(1);
  expect(pawnStructureSimilarity(fen, fen.replace('0 1','7 40'))).toBe(1);
  expect(positionSimilarity(fen, '4k3/8/7p/8/8/P7/8/4K3 w - - 0 1')).toBeLessThan(1);
});

it('calls material loss a candidate when there is no engine evidence of compensation', () => {
  const before = '4k3/8/8/8/8/8/3B4/4K3 w - - 0 1', after = '4k3/8/8/8/8/8/8/4K3 w - - 0 2';
  expect(sacrificeEvidence(before, after, 'WHITE', null)).toMatchObject({ piece: 'BISHOP', netLossCp: 300, verifiedCompensation: false });
  expect(sacrificeEvidence(before, after, 'WHITE', 0)).toMatchObject({ verifiedCompensation: true });
});
