import { describe, expect, it } from 'vitest';
import { coachDecision, coachGame, coachPosition, parseCoachCommand, resolveCoachMove } from '../../src/domain/intelligentCoach';
import type { CoachingFactSheet, PvLine } from '../../src/shared/types';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const BLACK_START = START.replace(' w ', ' b ');
const line = (multipv: number, cp: number, ...moves: string[]): PvLine => ({ multipv, cp, mate: null, depth: 20, moves });

describe('position coaching', () => {
  it('compares only complete legal engine variations and derives their trade-offs', () => {
    const result = coachPosition(START, [
      line(1, 35, 'e2e4', 'c7c5', 'g1f3'),
      line(2, 25, 'g1f3', 'd7d5', 'd2d4'),
      line(3, 24, 'd2d4', 'a8a7'),
      line(4, 23, 'e2e5'),
    ]);
    expect(result.engineBest?.pvSan).toEqual(['e4', 'c5', 'Nf3']);
    expect(result.practical?.san).toBe('Nf3');
    expect(result.practicalReason).toMatch(/develop/i);
    expect(result.candidates.map((move) => move.san)).toEqual(['e4', 'Nf3']);
    expect(result.candidates[1]?.pros.join(' ')).toMatch(/develop/i);
    expect(result.candidates[1]?.cons.join(' ')).toMatch(/10 centipawns/i);
    expect(result.plan.longTerm).toMatch(/develop/i);
  });

  it('labels a narrow decision with recorded clock pressure as high risk', () => {
    const result = coachPosition(START, [line(1, 180, 'd2d4'), line(2, -50, 'g1f3')], { remainingMs: 10_000 });
    expect(result.risk.level).toBe('HIGH');
    expect(result.risk.reasons.join(' ')).toMatch(/only one .*close/i);
    expect(result.risk.reasons.join(' ')).toMatch(/clock/i);
    expect(result.practical?.san).toBe('d4');
    expect(result.plan.longTerm).toMatch(/counterplay/i);
  });

  it('keeps risk unknown when there is only one sampled line in an otherwise unconstrained position', () => {
    const result = coachPosition(START, [line(1, 0, 'e2e4')]);
    expect(result.risk.level).toBe('UNKNOWN');
  });

  it('does not label the runner-up engine-best when the first line cannot be verified', () => {
    const result = coachPosition(START, [line(1, 20, 'e2e5'), line(2, 10, 'g1f3')]);
    expect(result.candidates.map(({ san }) => san)).toEqual(['Nf3']);
    expect(result.engineBest).toBeNull();
    expect(result.practical).toBeNull();
  });

  it('compares raw scores before recommending a practical candidate', () => {
    const result = coachPosition(START, [line(1, 2050, 'e2e4'), line(2, 1800, 'g1f3')]);
    expect(result.practical?.san).toBe('e4');
  });

  it('uses side-to-move scores for defensive plans', () => {
    const result = coachPosition(BLACK_START, [line(1, -185, 'e7e5'), line(2, -210, 'g8f6')]);
    expect(result.plan.longTerm).toMatch(/active defence/i);
  });

  it('does not recommend a line from a terminal position', () => {
    const result = coachPosition('7k/6Q1/6K1/8/8/8/8/8 b - - 0 1', []);
    expect(result.engineBest).toBeNull();
    expect(result.practical).toBeNull();
    expect(result.plan.immediate).toMatch(/no legal moves/i);
  });
});

const FORK_FINDING: CoachingFactSheet = {
  error_tier: 'BLUNDER', win_prob_drop: 25, played_move_san: 'Nf3', best_move_san: 'e4',
  is_near_equal: false, alternative_moves_san: [], tactical_motifs_allowed: ['FORK'], positional_laws_broken: [],
  opponent_threat_before_move: null, refutation_line_san: [], best_line_san: [], board_arrows: [],
  highlighted_squares: [], phase: 'OPENING',
};

describe('decision coaching', () => {
  it('qualifies the inferred gap and uses observed timing and training foundations', () => {
    const decision = coachDecision(FORK_FINDING, 'IMPULSIVE_BLITZ');
    expect(decision?.estimate).toMatch(/may.*two/i);
    expect(decision?.evidence.join(' ')).toMatch(/quickly in a difficult position/i);
    expect(decision?.skills).toEqual(['Checks, captures and threats', 'Forks']);
  });

  it('withholds a decision-gap claim for near-equal choices', () => {
    expect(coachDecision({ ...FORK_FINDING, error_tier: 'GOOD', is_near_equal: true })).toBeNull();
  });
});

describe('game coaching', () => {
  it('counts analysed moves, ranks both sides’ turning points, and reports the recorded result', () => {
    const story = coachGame([
      { id: '1', ply: 1, side: 'WHITE', san: 'e4', phase: 'OPENING', winProbDrop: 0 },
      { id: '2', ply: 2, side: 'BLACK', san: 'c5', phase: 'OPENING' },
      { id: '3', ply: 40, side: 'BLACK', san: 'Qe7', phase: 'MIDDLEGAME', winProbDrop: 18 },
      { id: '4', ply: 41, side: 'WHITE', san: 'Qd5', phase: 'MIDDLEGAME', winProbDrop: 24 },
      { id: '5', ply: 64, side: 'BLACK', san: 'Rh2#', phase: 'ENDGAME', winProbDrop: 0 },
    ], 'WHITE', '0-1');
    expect(story.coverage).toEqual({ analysed: 4, total: 5 });
    expect(story.turningPoints.map((point) => point.moveId)).toEqual(['4', '3']);
    expect(story.opening).toMatch(/opening/i);
    expect(story.strategy).toMatch(/middlegame/i);
    expect(story.ending).toMatch(/Black won.*endgame/i);
  });

  it('represents partial game records without inventing an opening or result', () => {
    const story = coachGame([], 'BLACK', '*');
    expect(story.coverage).toEqual({ analysed: 0, total: 0 });
    expect(story.turningPoints).toEqual([]);
    expect(story.ending).toMatch(/no result/i);
  });

  it.each([
    ['1-0', 'resign', 'White won when Black resigned.'],
    ['0-1', 'time forfeit', 'Black won when White ran out of time.'],
    ['0-1', 'mate', 'Black won by checkmate.'],
    ['1/2-1/2', 'AGREED_DRAW', 'The players agreed to a draw.'],
    ['1/2-1/2', 'stalemate', 'The game was drawn by stalemate.'],
    ['1/2-1/2', 'TIMEOUT_VS_INSUFFICIENT_MATERIAL', 'The game was drawn when one player ran out of time and the other could not checkmate.'],
    ['1/2-1/2', 'RESIGNATION', 'The game was drawn.'],
    ['1-0', 'unrecognised imported text', 'White won.'],
    [null, 'ABORT_BEFORE_FIRST_MOVE', 'The game was aborted before the first player move.'],
  ])('describes only a recorded reason compatible with %s and %s', (result, reason, ending) => {
    expect(coachGame([], 'WHITE', result, reason).ending).toBe(ending);
  });

  it('explains the turning point using a checked alternative and its plan when the game stores the engine line', () => {
    const story = coachGame([{ id: '1', ply: 1, side: 'WHITE', san: 'f3', phase: 'OPENING', fenBefore: START,
      winProbDrop: 24, engineLines: [line(1, 25, 'g1f3', 'd7d5')] }], 'WHITE', '0-1');
    expect(story.strategy).toMatch(/Nf3.*d5/);
    expect(story.strategy).toMatch(/develop the remaining bishops and knights/i);
  });
});

describe('board commands', () => {
  it('parses only documented commands and rejects ambiguous or out-of-range syntax', () => {
    expect(parseCoachCommand('  Show   the plan? ')).toEqual({ kind: 'PLAN' });
    expect(parseCoachCommand('go to ply 12')).toEqual({ kind: 'PLY', ply: 12 });
    expect(parseCoachCommand('play Nf3')).toEqual({ kind: 'MOVE', notation: 'Nf3' });
    expect(parseCoachCommand('go to ply 9007199254740992')).toBeNull();
    expect(parseCoachCommand('go to move 12')).toBeNull();
  });

  it('resolves only legal moves from the current board', () => {
    expect(resolveCoachMove(START, 'Nf3')).toBe('g1f3');
    expect(resolveCoachMove(START, 'e2e4')).toBe('e2e4');
    expect(resolveCoachMove(START, 'Qh5')).toBeNull();
    expect(resolveCoachMove(START, 'e2e5')).toBeNull();
    expect(resolveCoachMove('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'O-O')).toBe('e1g1');
  });
});
