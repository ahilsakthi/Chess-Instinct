import type { Db } from '../../shared/platform';
import type { Color, MistakeTier, Phase, TimeFlag } from '../../shared/types';
import { bool, int01, numOrNull, strOrNull } from './json';

export interface MoveRecord {
  id: string;
  gameId: string;
  ply: number;
  side: Color;
  fenBefore: string;
  fenAfter: string;
  uci: string;
  san: string;
  clientMoveId: string | null;
  clockRemainingMs: number | null;
  timeSpentMs: number | null;
  evalBeforeCp: number | null;
  evalAfterCp: number | null;
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  engineName: string | null;
  engineVersion: string | null;
  analysisDepth: number | null;
  winProbDrop: number | null;
  cpl: number | null;
  isNearEqual: boolean;
  complexityIndex: number | null;
  mistakeTier: MistakeTier | null;
  timeFlag: TimeFlag;
  isRootCause: boolean;
  linkedTerminalMoveId: string | null;
  phase: Phase | null;
  reflection: string | null;
  createdAt: string;
}

export interface NewMove {
  id: string;
  gameId: string;
  ply: number;
  side: Color;
  fenBefore: string;
  fenAfter: string;
  uci: string;
  san: string;
  clientMoveId: string | null;
  clockRemainingMs: number;
  timeSpentMs: number;
  engineName?: string | null;
  engineVersion?: string | null;
  createdAt: string;
}

/** Teaching-mode feedback written onto the player's move (columns not covered by the immutability trigger). */
export interface MoveFeedbackUpdate {
  winProbDrop: number;
  mistakeTier: MistakeTier | null;
  isNearEqual: boolean;
  bestMoveSan: string | null;
  phase: Phase | null;
}

export interface MoveAnalysisUpdate {
  evalBeforeCp: number | null;
  evalAfterCp: number | null;
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  analysisDepth: number | null;
  winProbDrop: number | null;
  cpl: number | null;
  isNearEqual: boolean;
  complexityIndex: number | null;
  mistakeTier: MistakeTier | null;
  timeFlag: TimeFlag;
  phase: Phase | null;
}

type Row = Record<string, unknown>;

export function mapMoveRow(r: Row): MoveRecord {
  return {
    id: String(r.id),
    gameId: String(r.game_id),
    ply: Number(r.ply),
    side: r.side as Color,
    fenBefore: String(r.fen_before),
    fenAfter: String(r.fen_after),
    uci: String(r.uci),
    san: String(r.san),
    clientMoveId: strOrNull(r.client_move_id),
    clockRemainingMs: numOrNull(r.clock_remaining_ms),
    timeSpentMs: numOrNull(r.time_spent_ms),
    evalBeforeCp: numOrNull(r.eval_before_cp),
    evalAfterCp: numOrNull(r.eval_after_cp),
    bestMoveUci: strOrNull(r.best_move_uci),
    bestMoveSan: strOrNull(r.best_move_san),
    engineName: strOrNull(r.engine_name),
    engineVersion: strOrNull(r.engine_version),
    analysisDepth: numOrNull(r.analysis_depth),
    winProbDrop: numOrNull(r.win_prob_drop),
    cpl: numOrNull(r.cpl),
    isNearEqual: bool(r.is_near_equal),
    complexityIndex: numOrNull(r.complexity_index),
    mistakeTier: (r.mistake_tier ?? null) as MistakeTier | null,
    timeFlag: (r.time_flag ?? 'NORMAL') as TimeFlag,
    isRootCause: bool(r.is_root_cause),
    linkedTerminalMoveId: strOrNull(r.linked_terminal_move_id),
    phase: (r.phase ?? null) as Phase | null,
    reflection: strOrNull(r.player_reflection),
    createdAt: String(r.created_at),
  };
}

export class MovesRepo {
  constructor(private readonly db: Db) {}

  async insert(m: NewMove): Promise<void> {
    await this.db.run(
      `INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san, client_move_id,
         clock_remaining_ms, time_spent_ms, engine_name, engine_version, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [m.id, m.gameId, m.ply, m.side, m.fenBefore, m.fenAfter, m.uci, m.san, m.clientMoveId,
        m.clockRemainingMs, m.timeSpentMs, m.engineName ?? null, m.engineVersion ?? null, m.createdAt],
    );
  }

  async listByGame(gameId: string): Promise<MoveRecord[]> {
    const rows = await this.db.all<Row>('SELECT * FROM game_moves WHERE game_id = ? ORDER BY ply ASC', [gameId]);
    return rows.map(mapMoveRow);
  }

  async getByClientMoveId(clientMoveId: string): Promise<MoveRecord | null> {
    const r = await this.db.get<Row>('SELECT * FROM game_moves WHERE client_move_id = ?', [clientMoveId]);
    return r ? mapMoveRow(r) : null;
  }

  async getByPly(gameId: string, ply: number): Promise<MoveRecord | null> {
    const r = await this.db.get<Row>('SELECT * FROM game_moves WHERE game_id = ? AND ply = ?', [gameId, ply]);
    return r ? mapMoveRow(r) : null;
  }

  async last(gameId: string): Promise<MoveRecord | null> {
    const r = await this.db.get<Row>('SELECT * FROM game_moves WHERE game_id = ? ORDER BY ply DESC LIMIT 1', [gameId]);
    return r ? mapMoveRow(r) : null;
  }

  /** Post-game analysis columns (never the immutable move columns). Evals: MOVER's perspective (EVAL_CONVENTION). */
  async setAnalysis(id: string, a: MoveAnalysisUpdate): Promise<void> {
    await this.db.run(
      `UPDATE game_moves SET eval_before_cp = ?, eval_after_cp = ?, best_move_uci = ?, best_move_san = ?, analysis_depth = ?,
         win_prob_drop = ?, cpl = ?, is_near_equal = ?, complexity_index = ?, mistake_tier = ?, time_flag = ?, phase = ? WHERE id = ?`,
      [a.evalBeforeCp, a.evalAfterCp, a.bestMoveUci, a.bestMoveSan, a.analysisDepth, a.winProbDrop, a.cpl, int01(a.isNearEqual),
        a.complexityIndex, a.mistakeTier, a.timeFlag, a.phase, id],
    );
  }

  async setFeedback(id: string, f: MoveFeedbackUpdate): Promise<void> {
    await this.db.run(
      'UPDATE game_moves SET win_prob_drop = ?, mistake_tier = ?, is_near_equal = ?, best_move_san = ?, phase = COALESCE(?, phase) WHERE id = ?',
      [f.winProbDrop, f.mistakeTier, int01(f.isNearEqual), f.bestMoveSan, f.phase, id],
    );
  }

  async setReflection(gameId: string, moveId: string, text: string): Promise<string | null> {
    const reflection = text.trim() || null;
    if (reflection && reflection.length > 500) throw new Error('Keep your note to 500 characters.');
    const result = await this.db.run(
      `UPDATE game_moves SET player_reflection = ? WHERE id = ? AND game_id = ? AND EXISTS (
         SELECT 1 FROM games g WHERE g.id = game_moves.game_id AND g.status = 'COMPLETED' AND g.player_color = game_moves.side
       )`, [reflection, moveId, gameId],
    );
    if (result.changes !== 1) throw new Error('Choose your move from a finished game.');
    return reflection;
  }
}
