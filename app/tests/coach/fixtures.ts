import type { Db } from '../../src/shared/platform';
import type { CoachingFactSheet } from '../../src/shared/types';

/** Ten hand-chosen blunders: FEN before, played UCI, expected motif, engine refutation used for unit tests. */
export const BLUNDERS: Array<{ name: string; fen: string; uci: string; motif: string; refutation: string[] }> = [
  { name: 'hanging queen (Qg4??)', fen: 'rnbqkb1r/pppp1ppp/5n2/4p3/4P3/2N5/PPPP1PPP/R1BQKBNR w KQkq - 2 3', uci: 'd1g4', motif: 'HANGING_PIECE', refutation: ['f6g4'] },
  { name: 'hanging bishop (Bb5??)', fen: 'rnbqkbnr/pp1ppppp/2p5/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2', uci: 'f1b5', motif: 'HANGING_PIECE', refutation: ['c6b5'] },
  { name: 'royal knight fork Ne2+', fen: 'r1bq1rk1/ppp2ppp/8/8/3n4/5N2/PPPQ1PPP/R1B2RK1 w - - 0 1', uci: 'd2c3', motif: 'FORK', refutation: ['d4e2', 'g1h1', 'e2c3'] },
  { name: 'queen fork Qa5+', fen: 'rnbqkbnr/pp2pppp/2pp4/8/3P1B2/4P3/PPP1NPPP/RN1QKB1R w KQkq - 0 1', uci: 'f4g5', motif: 'FORK', refutation: ['d8a5', 'b1c3', 'a5g5'] },
  { name: 'king walks into pin', fen: '2b1r1k1/ppp2ppp/8/8/4N3/8/PPP3PP/3R1K2 w - - 0 1', uci: 'f1e1', motif: 'PIN', refutation: ['f7f5'] },
  { name: 'bishop skewer K+Q', fen: 'r1b2rk1/pp2qppp/8/8/8/8/PP1BKPPP/RQ5R w - - 0 1', uci: 'e2d3', motif: 'SKEWER', refutation: ['c8f5'] },
  { name: 'discovered check wins queen', fen: 'rnbqr1k1/pppp1ppp/8/8/4n3/8/PPPP1PPP/RNBQKB1R w KQ - 0 1', uci: 'd1g4', motif: 'DISCOVERED_ATTACK', refutation: ['e4g3'] },
  { name: 'back-rank mate', fen: '4r1k1/p4ppp/8/8/8/8/P4PPP/3R2K1 w - - 0 1', uci: 'd1d7', motif: 'BACK_RANK_WEAKNESS', refutation: ['e8e1'] },
  { name: "scholar's mate", fen: 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3', uci: 'g8f6', motif: 'MATE_THREAT', refutation: ['h5f7'] },
  { name: 'overloaded queen', fen: 'r4rk1/pppq1ppp/4p3/3n1b2/2B5/5Q2/PPP2PPP/RN3RK1 b - - 0 1', uci: 'e6e5', motif: 'OVERLOADED_DEFENDER', refutation: ['f3d5', 'd7d5', 'c4d5'] },
];

export function syntheticFactSheet(over: Partial<CoachingFactSheet> = {}): CoachingFactSheet {
  return {
    error_tier: 'BLUNDER', win_prob_drop: 28.4, played_move_san: 'Nxd5', best_move_san: 'Re1', is_near_equal: false,
    alternative_moves_san: ['Bf4'], tactical_motifs_allowed: [], positional_laws_broken: [],
    opponent_threat_before_move: { uci: 'e4e5', san: 'e5', target_square: 'f6' },
    refutation_line_san: ['Bxd5', 'Qxd5', 'Qa4+', 'Bd7', 'Qxd7+'], best_line_san: ['Re1', 'Be7', 'Bf1', 'O-O', 'd4'],
    board_arrows: [{ orig: 'g2', dest: 'd5', brush: 'red' }, { orig: 'f1', dest: 'e1', brush: 'green' }],
    highlighted_squares: ['d5', 'd7', 'g8'], phase: 'MIDDLEGAME', ...over,
  };
}

export const seqIds = (prefix = 'id') => { let n = 0; return { newId: () => `${prefix}-${++n}` }; };

/** Inserts a completed game and its moves so FK-bound rows can be written. */
export async function insertGame(db: Db, gameId: string, moves: Array<{ id: string; ply: number; side: 'WHITE' | 'BLACK'; fen: string; uci: string; san: string }>) {
  await db.run(
    `INSERT INTO games (id, source, player_color, opponent_name, time_control_initial_sec, time_control_increment_sec,
      current_fen, white_clock_ms, black_clock_ms, status) VALUES (?, 'OTB_PGN_UPLOAD', 'WHITE', 'bot', 900, 10, ?, 0, 0, 'COMPLETED')`,
    [gameId, moves[0]?.fen ?? 'startpos'],
  );
  for (const m of moves) {
    await db.run('INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [m.id, gameId, m.ply, m.side, m.fen, m.fen, m.uci, m.san]);
  }
}
