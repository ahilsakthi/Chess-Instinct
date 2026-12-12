import type { Db, IdSource, TimeSource } from '../../src/shared/platform';
import { legalUcis,positionFromFen,playUci } from '../../src/domain/drawRules';
import { uciToSan } from '../../src/domain/featureExtractor';

export class FakeTime implements TimeSource {
  constructor(public ms = Date.parse('2026-12-01T10:00:00.000Z')) {}
  nowMs() { return this.ms; }
  nowIso() { return new Date(this.ms).toISOString(); }
  advanceHours(h: number) { this.ms += h * 3_600_000; }
  advanceDays(d: number) { this.ms += d * 86_400_000; }
  set(iso: string) { this.ms = Date.parse(iso); }
}

export function seqIds(prefix = 'id'): IdSource {
  let n = 0;
  return { newId: () => `${prefix}-${String(++n).padStart(6, '0')}` };
}

/** Scholar's-mate style puzzle: setup Black ...Nf6??, solution Qxf7#. */
export const MATE_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3';
export const MATE_MOVES = ['g8f6', 'h5f7'];

export async function insertPuzzle(db: Db, p: { id: string; rating: number; themes?: string[]; fen?: string; moves?: string[] }): Promise<void> {
  const themes = p.themes ?? ['mateIn1'];
  await db.run(
    'INSERT INTO puzzles (puzzle_id, fen, moves_uci, rating, rating_deviation, popularity, nb_plays, themes) VALUES (?, ?, ?, ?, 80, 90, 1000, ?)',
    [p.id, p.fen ?? MATE_FEN, JSON.stringify(p.moves ?? MATE_MOVES), p.rating, JSON.stringify(themes)]);
  for (const t of themes) await db.run('INSERT INTO puzzle_themes (puzzle_id, theme) VALUES (?, ?)', [p.id, t]);
}

export async function insertPuzzles(db: Db, n: number, opts: { from?: number; rating?: (i: number) => number; themes?: (i: number) => string[]; prefix?: string } = {}): Promise<string[]> {
  const ids: string[] = [];
  await db.transaction(async (tx) => {
    for (let i = 0; i < n; i++) {
      const id = `${opts.prefix ?? 'p'}${String((opts.from ?? 0) + i).padStart(5, '0')}`;
      await insertPuzzle(tx, { id, rating: opts.rating ? opts.rating(i) : 1600, themes: opts.themes ? opts.themes(i) : ['mateIn1'] });
      ids.push(id);
    }
  });
  return ids;
}

/** Minimal completed game row (for debrief / calibration / KPI tests). */
export async function insertGame(db: Db, g: {
  id: string; playerColor?: 'WHITE' | 'BLACK'; result?: string; source?: string; cap?: number | null; opponentRating?: number | null;
  completedAt: string; initialSec?: number; openingAcpl?: number | null; middlegameAcpl?: number | null; middlegameBlunders?: number | null;
  eval15?: number | null; clock15?: number | null; active?:boolean;
}): Promise<void> {
  await db.run(
    `INSERT INTO games (id, source, player_color, opponent_name, opponent_rating, engine_strength_cap, time_control_initial_sec, time_control_increment_sec,
       current_fen, white_clock_ms, black_clock_ms, status, result, opening_acpl, middlegame_acpl, middlegame_blunders, eval_at_move_15, clock_reserve_pct_move_15,
       started_at, completed_at, analysis_status)
     VALUES (?, ?, ?, 'Opp', ?, ?, ?, 10, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DONE')`,
    [g.id, g.source ?? 'IN_APP_SPARRING', g.playerColor ?? 'WHITE', g.opponentRating ?? null, g.cap ?? null, g.initialSec ?? 900, g.active?'ACTIVE':'COMPLETED',g.result ?? '1/2-1/2',
      g.openingAcpl ?? null, g.middlegameAcpl ?? null, g.middlegameBlunders ?? null, g.eval15 ?? null, g.clock15 ?? null, g.completedAt, g.completedAt]);
}

/** A finished standard Sparring game against the ladder engine with `playerMoves` moves by the player (for the D-29 assessment rule). */
export async function insertSparringGame(db: Db, g: {
  id: string; at: string; result: string; cap?: number | null; playerColor?: 'WHITE' | 'BLACK'; playerMoves?: number; termination?: string;
  source?: string; profile?: string; startingFen?: string;
}): Promise<void> {
  const color = g.playerColor ?? 'WHITE';
  const start=g.startingFen ?? 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  await db.run(
    `INSERT INTO games (id, source, engine_profile, player_color, opponent_name, engine_strength_cap, time_control_initial_sec, time_control_increment_sec,
       starting_fen, current_fen, white_clock_ms, black_clock_ms, status, result, termination_reason, started_at, completed_at, analysis_status)
     VALUES (?, ?, ?, ?, 'Opp', ?, 900, 10, ?, ?, 0, 0, 'ACTIVE', ?, ?, ?, ?, 'DONE')`,
    [g.id, g.source ?? 'IN_APP_SPARRING', g.profile ?? 'LADDER_CLUB_PLUS', color, g.cap === undefined ? 2100 : g.cap,
      start,start,g.result, g.termination ?? 'RESIGNATION', g.at, g.at]);
  const n = g.playerMoves ?? 12;
  const plies = color === 'WHITE' ? Math.max(0, 2 * n - 1) : 2 * n; // exactly n of them are the player's
  let fen=start;
  for (let i = 0; i < plies; i++) {
    const legal=legalUcis(positionFromFen(fen)),preferred=['b1a3','b8a6','a3b1','a6b8'][i%4]!,uci=legal.includes(preferred)?preferred:legal[0]!;
    if(!uci)throw new Error('The assessment fixture ended before its requested move count.');
    const after=playUci(fen,uci),san=uciToSan(fen,uci);
    await db.run('INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [`${g.id}-m${i}`, g.id, i + 1, i % 2 === 0 ? 'WHITE' : 'BLACK', fen,after,uci,san]);
    await db.run('UPDATE games SET current_fen=? WHERE id=?',[after,g.id]);
    fen=after;
  }
  await db.run("UPDATE games SET current_fen=?,status='COMPLETED' WHERE id=?",[fen,g.id]);
}
