import { CoachService } from '../../src/services/coachService';
import { defaultLibrary, extractSanTokens, renderAutopsy } from '../../src/domain/coachTemplates';
import { applyUci, detectPhase, extractFeatures, mateInOneMoves, positionFromFen } from '../../src/domain/featureExtractor';
import { syntheticFactSheet } from './fixtures';
import type { AnalysisProvider } from '../../src/shared/ports';
import type { AnalysisResult, PvLine } from '../../src/shared/types';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function scored(uci: string, cp: number | null, multipv = 1, depth = 20, mate: number | null = null): PvLine {
  return { moves: [uci], cp, mate, depth, multipv };
}

function analysed(fen: string, ...lines: PvLine[]): AnalysisResult {
  return { fen, engine: 'STOCKFISH_WASM', depth: 20, lines };
}

it('does not call a stalemate a judgment call when the previous engine list ranked the move second', async () => {
  const before = '7k/4Q3/6K1/8/8/8/8/8 w - - 0 1';
  const analysis: AnalysisProvider = { async analyse(fen) {
    return fen === before ? analysed(fen, scored('e7d8', 900), scored('e7f7', 895, 2))
      : analysed(fen, scored('h8g8', -900));
  } };
  const { factSheet, rendered } = await new CoachService({ analysis }).autopsy({ fenBefore: before, playedUci: 'e7f7', moverColor: 'WHITE' });
  expect(factSheet).toMatchObject({ error_tier: 'BLUNDER', is_near_equal: false, best_move_san: 'Qd8#' });
  expect(factSheet.alternative_moves_san).not.toContain('Qf7');
  expect(rendered.template_ids).not.toContain('judg.l1');
});

it('does not use differently searched depths to label or list an equivalent choice', async () => {
  const analysis: AnalysisProvider = { async analyse(fen) {
    return fen === START ? analysed(fen, scored('e2e4', 30), scored('d2d4', 29, 2, 19))
      : analysed(fen, scored('e7e5', -29));
  } };
  const { factSheet } = await new CoachService({ analysis }).autopsy({ fenBefore: START, playedUci: 'd2d4', moverColor: 'WHITE' });
  expect(factSheet).toMatchObject({ is_near_equal: false, alternative_moves_san: [] });
});

it('keeps an exact tablebase loss as a blunder despite close earlier engine scores', async () => {
  const before = '4k3/8/8/2q5/3Q4/8/8/4K3 w - - 0 1';
  const after = applyUci(before, 'e1f1');
  const analysis: AnalysisProvider = { async analyse(fen) {
    if (fen === before) return analysed(fen, scored('d4c5', 500), scored('e1f1', 495, 2));
    return analysed(fen, scored('c5d4', fen === after ? 600 : 400));
  } };
  const { factSheet, rendered } = await new CoachService({ analysis, tablebase: {
    async probe(fen) { return fen === before || fen === after ? { wdl: 2, dtz: 1, bestMoves: [], category: 'win' } : null; },
  } }).autopsy({ fenBefore: before, playedUci: 'e1f1', moverColor: 'WHITE' });
  expect(factSheet).toMatchObject({ error_tier: 'BLUNDER', is_near_equal: false, refutation_line_san: ['Qxd4'] });
  expect(rendered.template_ids).not.toContain('judg.l1');
});

it('uses the legally replayed mate from the actual reply over an earlier close score for the played move', async () => {
  const before = 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3';
  const analysis: AnalysisProvider = { async analyse(fen) {
    return fen === before ? analysed(fen, scored('g7g6', 20), scored('g8f6', 18, 2))
      : analysed(fen, scored('h5f7', null, 1, 20, 1));
  } };
  const { factSheet, rendered } = await new CoachService({ analysis }).autopsy({ fenBefore: before, playedUci: 'g8f6', moverColor: 'BLACK' });
  expect(factSheet).toMatchObject({ error_tier: 'BLUNDER', is_near_equal: false, refutation_line_san: ['Qxf7#'] });
  expect(factSheet.alternative_moves_san).not.toContain('Nf6');
  expect(rendered.template_ids).not.toContain('judg.l1');
});

it('requires a mate-in-one reply to end in checkmate before overriding an earlier comparison', async () => {
  const analysis: AnalysisProvider = { async analyse(fen) {
    return fen === START ? analysed(fen, scored('e2e4', 30), scored('d2d4', 29, 2))
      : analysed(fen, scored('e7e5', null, 1, 20, 1));
  } };
  const { factSheet } = await new CoachService({ analysis }).autopsy({ fenBefore: START, playedUci: 'd2d4', moverColor: 'WHITE' });
  expect(factSheet).toMatchObject({ error_tier: 'BEST', is_near_equal: true, refutation_line_san: [] });
});

it('does not punish a best move with a red arrow, broken laws or a needless threat search', async () => {
  const calls: string[] = [];
  const analysis: AnalysisProvider = { async analyse(fen) {
    calls.push(fen);
    return { fen, depth: 20, engine: 'STOCKFISH_WASM', lines: [{ cp: 0, mate: null, depth: 20, multipv: 1, moves: [fen === START ? 'h2h3' : 'e7e5'] }] };
  } };
  const { factSheet } = await new CoachService({ analysis }).autopsy({ fenBefore: START, playedUci: 'h2h3', moverColor: 'WHITE' });
  expect(factSheet.error_tier).toBe('BEST');
  expect(factSheet.positional_laws_broken).toEqual([]);
  expect(factSheet.board_arrows.some((a) => a.brush === 'red')).toBe(false);
  expect(calls).toHaveLength(2);
});

it('does not log missing lower-priority templates after a usable motif was selected', () => {
  const fs = syntheticFactSheet({ tactical_motifs_allowed: ['FORK', 'PIN'] });
  const library = { ...defaultLibrary(), templates: defaultLibrary().templates.filter((t) => t.code !== 'PIN') };
  expect(renderAutopsy(fs, { library }).events).toEqual([]);
});

it('recognizes a prose plan label without inventing a bishop move, while still guarding split moves', () => {
  expect(extractSanTokens('Plan B e4 opens the centre.')).toEqual(['e4']);
  expect(extractSanTokens('Try B e4.')).toEqual(['Be4']);
  expect(extractSanTokens('Try N f 3.')).toEqual(['Nf3']);
});

it('keeps queen and rook combat in the middlegame, and recognizes queen-only endings', () => {
  expect(detectPhase('3q2k1/5ppp/8/8/8/8/5PPP/3QR1K1 w - - 0 25')).toBe('MIDDLEGAME');
  expect(detectPhase('3q2k1/5ppp/8/8/8/8/5PPP/3Q2K1 w - - 0 25')).toBe('ENDGAME');
});

it('includes a mating rook underpromotion among legal mates', () => {
  expect(mateInOneMoves(positionFromFen('k7/2P5/1K6/8/8/8/8/8 w - - 0 1')).some((m) => m.promotion === 'rook')).toBe(true);
});

it('detects a hanging rook when its apparent defender is pinned', () => {
  const result = extractFeatures({ fenBefore: '3r3k/8/8/8/6b1/5N2/4K3/3R4 w - - 0 1', playedUci: 'd1d4', refutationUci: ['d8d4'] });
  expect(result.tacticalMotifs).toContain('HANGING_PIECE');
});

it('does not claim a hanging piece from a pinned attacker that cannot legally capture', () => {
  const result = extractFeatures({ fenBefore: '5k2/8/8/5n2/8/8/8/K2R1R2 w - - 0 1', playedUci: 'd1d4' });
  expect(result.tacticalMotifs).not.toContain('HANGING_PIECE');
});

it('counts the second attacker when one defender cannot complete an equal exchange', () => {
  const result = extractFeatures({ fenBefore: '3r3k/8/8/8/4R1r1/8/8/K2R4 w - - 0 1', playedUci: 'e4d4', refutationUci: ['d8d4', 'd1d4', 'g4d4'] });
  expect(result.tacticalMotifs).toContain('HANGING_PIECE');
});

it('describes chance changes as points out of 100 rather than a relative percentage', () => {
  const { rendered } = renderAutopsy(syntheticFactSheet({ tactical_motifs_allowed: ['HANGING_PIECE'], win_prob_drop: 14 }));
  expect(rendered.layer1_tactical_refutation).toContain('14.0 points out of 100');
  expect(rendered.layer1_tactical_refutation).not.toContain('14.0% of your winning chances');
});
