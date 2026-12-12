import { Chess, isNormal, kingCastlesTo, makeSquare, parseUci } from 'chessops';
import { castlingSide } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import type { AnalysisProvider } from '../shared/ports';
import type { Db, IdSource, TimeSource } from '../shared/platform';
import { BOT_PRESETS } from '../domain/practice';

interface CoreLock { withCasualGameLock<T>(gameId: string, fn: () => Promise<T>): Promise<T> }
interface GameRow extends Record<string, unknown> {
  id: string; source: string; status: string; current_fen: string; starting_fen: string; player_color: 'WHITE' | 'BLACK';
  white_clock_ms: number; black_clock_ms: number; clock_running_since: string | null; time_control_increment_sec: number;
}
interface MoveRow extends Record<string, unknown> { id: string; game_id: string; ply: number; side: string; fen_before: string; fen_after: string }
export interface CasualState { takeBacksRemaining: number; freeHintAvailable: boolean }
export interface CasualHint { san: string; from: string; to: string; free: boolean }

/** The only mutable branch flow: explicitly registered local bot games, with every removed row archived first. */
export class CasualPlay {
  constructor(private readonly d: { db: Db; time: TimeSource; ids: IdSource; engine: AnalysisProvider; gameCore: CoreLock; assertFairPlay(): Promise<void> }) {}

  async setup(gameId: string, botId: string): Promise<void> {
    if (!BOT_PRESETS.some((b) => b.id === botId)) throw new Error('Choose one of the six practice bots.');
    await this.d.db.transaction(async (tx) => {
      const game = await tx.get<GameRow>('SELECT * FROM games WHERE id = ?', [gameId]);
      if (!game || game.source !== 'IN_APP_COACHING' || game.status !== 'ACTIVE') throw new Error('Help is only available in a casual coaching game against a local bot.');
      const played = await tx.get<{ n: number }>('SELECT COUNT(*) n FROM game_moves WHERE game_id = ? AND side = ?', [gameId, game.player_color]);
      if (played?.n) throw new Error('A casual game must be registered before the player makes a move.');
      await tx.run('INSERT INTO casual_play(game_id, bot_id, free_hint_used, hint_uses) VALUES (?, ?, 0, 0)', [gameId, botId]);
    });
  }

  async state(gameId: string): Promise<CasualState | null> {
    const row = await this.d.db.get<{ free_hint_used: number; used: number }>(`SELECT c.free_hint_used,
      (SELECT COUNT(*) FROM casual_branches b WHERE b.game_id = c.game_id AND b.state = 'DONE') used
      FROM casual_play c WHERE c.game_id = ?`, [gameId]);
    return row ? { takeBacksRemaining: Math.max(0, 3 - row.used), freeHintAvailable: !row.free_hint_used } : null;
  }

  private async game(db: Db, id: string): Promise<GameRow> {
    const game = await db.get<GameRow>('SELECT g.* FROM games g JOIN casual_play c ON c.game_id = g.id WHERE g.id = ?', [id]);
    if (!game || game.source !== 'IN_APP_COACHING') throw new Error('This help is only for a casual game against a local bot.');
    if (game.status !== 'ACTIVE') throw new Error('This game has finished. Start another game to use help.');
    return game;
  }

  private clocks(game: GameRow): { white: number; black: number } {
    const elapsed = game.clock_running_since ? Math.max(0, this.d.time.nowMs() - Date.parse(game.clock_running_since)) : 0;
    const whiteTurn = game.current_fen.split(' ')[1] === 'w';
    return { white: Math.max(0, game.white_clock_ms - (whiteTurn ? elapsed : 0)), black: Math.max(0, game.black_clock_ms - (whiteTurn ? 0 : elapsed)) };
  }

  private async endOnFlag(tx: Db, game: GameRow, clocks: { white: number; black: number }): Promise<boolean> {
    if (clocks.white > 0 && clocks.black > 0) return false;
    const position = Chess.fromSetup(parseFen(game.current_fen).unwrap()).unwrap();
    const opponentCannotMate = position.hasInsufficientMaterial(clocks.white <= 0 ? 'black' : 'white');
    await tx.run(`UPDATE games SET white_clock_ms = ?, black_clock_ms = ?, clock_running_since = NULL,
      status = 'COMPLETED', result = ?, termination_reason = ?, completed_at = ? WHERE id = ?`,
    [clocks.white, clocks.black, opponentCannotMate ? '1/2-1/2' : clocks.white <= 0 ? '0-1' : '1-0',
      opponentCannotMate ? 'TIMEOUT_VS_INSUFFICIENT_MATERIAL' : 'TIME_FORFEIT', this.d.time.nowIso(), game.id]);
    return true;
  }

  /** Returns ended when the clock flagged before a branch could be made; no move is removed in that case. */
  async takeBack(gameId: string): Promise<{ ended: boolean }> {
    await this.d.assertFairPlay();
    return this.d.gameCore.withCasualGameLock(gameId, () => this.d.db.transaction(async (tx) => {
      const game = await this.game(tx, gameId);
      const used = await tx.get<{ n: number }>("SELECT COUNT(*) n FROM casual_branches WHERE game_id = ? AND state = 'DONE'", [gameId]);
      if ((used?.n ?? 0) >= 3) throw new Error('You have used all three take-backs. Keep trying, or finish this game and start another.');
      const clocks = this.clocks(game);
      if (await this.endOnFlag(tx, game, clocks)) return { ended: true };
      const moves = await tx.all<MoveRow>('SELECT * FROM game_moves WHERE game_id = ? ORDER BY ply', [gameId]);
      const playerMove = [...moves].reverse().find((m) => m.side === game.player_color);
      if (!playerMove) throw new Error('Make a move before using a take-back.');
      const targetPly = playerMove.ply - 1, removed = moves.filter((m) => m.ply > targetPly);
      const fromPly = moves.at(-1)!.ply;
      const autopsies = await tx.all('SELECT * FROM coaching_autopsies WHERE game_move_id IN (SELECT id FROM game_moves WHERE game_id = ? AND ply > ?)', [gameId, targetPly]);
      const journals = await tx.all('SELECT * FROM mistake_journal WHERE source_game_move_id IN (SELECT id FROM game_moves WHERE game_id = ? AND ply > ?)', [gameId, targetPly]);
      const attempts = await tx.all('SELECT * FROM journal_attempts WHERE journal_id IN (SELECT id FROM mistake_journal WHERE source_game_move_id IN (SELECT id FROM game_moves WHERE game_id = ? AND ply > ?))', [gameId, targetPly]);
      const linkedMoves = await tx.all('SELECT * FROM game_moves WHERE linked_terminal_move_id IN (SELECT id FROM game_moves WHERE game_id = ? AND ply > ?)', [gameId, targetPly]);
      const increment = game.time_control_increment_sec * 1000;
      // Remove the credits earned by the discarded moves, while retaining all time spent thinking on that branch.
      const white = Math.max(0, clocks.white - increment * removed.filter((m) => m.side === 'WHITE').length);
      const black = Math.max(0, clocks.black - increment * removed.filter((m) => m.side === 'BLACK').length);
      const branchId = this.d.ids.newId();
      const branchJson = JSON.stringify({ game, moves: removed, autopsies, journals, attempts, linkedMoves });
      await tx.run(`INSERT INTO casual_branches(id,game_id,from_ply,target_ply,original_fen,target_fen,
        original_white_ms,original_black_ms,target_white_ms,target_black_ms,branch_json,state,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'APPLYING',?)`,
      [branchId, gameId, fromPly, targetPly, game.current_fen, playerMove.fen_before, game.white_clock_ms, game.black_clock_ms, white, black, branchJson, this.d.time.nowIso()]);
      await tx.run('UPDATE game_moves SET linked_terminal_move_id = NULL, is_root_cause = 0 WHERE linked_terminal_move_id IN (SELECT id FROM game_moves WHERE game_id = ? AND ply > ?)', [gameId, targetPly]);
      await tx.run('DELETE FROM mistake_journal WHERE source_game_move_id IN (SELECT id FROM game_moves WHERE game_id = ? AND ply > ?)', [gameId, targetPly]);
      // Delete newest first so a self-referencing analysis link inside the branch never leaves a dangling reference.
      for (const move of [...removed].reverse()) await tx.run('DELETE FROM game_moves WHERE id = ?', [move.id]);
      await tx.run(`UPDATE games SET current_fen = ?, white_clock_ms = ?, black_clock_ms = ?, clock_running_since = NULL,
        halfmove_clock = ?, analysis_status = 'PENDING' WHERE id = ?`, [playerMove.fen_before, white, black, Number(playerMove.fen_before.split(' ')[4]), gameId]);
      await tx.run("UPDATE casual_branches SET state = 'DONE' WHERE id = ?", [branchId]);
      await tx.run('INSERT INTO audit_log(id,event,detail,created_at) VALUES(?,?,?,?)', [this.d.ids.newId(), 'CASUAL_BRANCH', JSON.stringify({ gameId, branchId, targetPly, fromPly }), this.d.time.nowIso()]);
      if (white <= 0 || black <= 0) {
        const rewound = { ...game, current_fen: playerMove.fen_before, white_clock_ms: white, black_clock_ms: black, clock_running_since: null };
        await this.endOnFlag(tx, rewound, { white, black });
        return { ended: true };
      }
      return { ended: false };
    }));
  }

  async hint(gameId: string): Promise<CasualHint> {
    await this.d.assertFairPlay();
    const result = await this.d.gameCore.withCasualGameLock(gameId, async () => {
      const game = await this.game(this.d.db, gameId);
      const playerTurn = game.current_fen.split(' ')[1] === (game.player_color === 'WHITE' ? 'w' : 'b');
      if (!playerTurn) throw new Error('Wait for the bot to finish its move.');
      const search = await this.d.engine.analyse(game.current_fen, { depth: 12, multiPv: 1 });
      const uci = search.lines[0]?.moves[0], move = uci ? parseUci(uci) : undefined;
      const position = Chess.fromSetup(parseFen(game.current_fen).unwrap()).unwrap();
      if (!move || !isNormal(move) || !position.isLegal(move)) throw new Error('A hint is not ready. Try again in a moment.');
      const side = castlingSide(position, move);
      const answer = { san: makeSan(position, move), from: makeSquare(move.from), to: makeSquare(side ? kingCastlesTo(position.turn, side) : move.to) };
      return this.d.db.transaction(async (tx) => {
        const latest = await this.game(tx, gameId);
        if (latest.current_fen !== game.current_fen) throw new Error('The position changed. Ask for a hint on your next turn.');
        if (await this.endOnFlag(tx, latest, this.clocks(latest))) return null;
        const state = await tx.get<{ free_hint_used: number }>('SELECT free_hint_used FROM casual_play WHERE game_id = ?', [gameId]);
        const free = !state?.free_hint_used;
        await tx.run('UPDATE casual_play SET free_hint_used = 1, hint_uses = hint_uses + 1 WHERE game_id = ?', [gameId]);
        await tx.run('INSERT INTO audit_log(id,event,detail,created_at) VALUES(?,?,?,?)', [this.d.ids.newId(), 'CASUAL_HINT', JSON.stringify({ gameId, free, ply: game.current_fen.split(' ')[5] }), this.d.time.nowIso()]);
        return { ...answer, free };
      });
    });
    if (!result) throw new Error('Time ran out. This game has finished.');
    return result;
  }
}
