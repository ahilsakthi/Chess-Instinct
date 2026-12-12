import type { Db, TimeSource } from '../shared/platform';
import type { Color } from '../shared/types';
import type { CommitMoveInput, CommitMoveResult } from './gameService';

export type LocalOutcome = { kind: 'DRAW' } | { kind: 'RESIGN'; side: Color };
export interface LocalCore {
  commitLocalPly(input: CommitMoveInput): Promise<CommitMoveResult>;
  finishLocalGame(gameId: string, outcome: LocalOutcome): Promise<void>;
}

/** An explicit two-player marker lets the core accept either side without ever enabling an engine. */
export class LocalPlay {
  constructor(private readonly d: { db: Db; time: TimeSource; gameCore: LocalCore }) {}
  async setup(gameId: string, transaction?: Db): Promise<void> {
    const db = transaction ?? this.d.db;
    const game = await db.get<{ source: string; status: string }>('SELECT source,status FROM games WHERE id=?', [gameId]);
    if (!game || game.status !== 'ACTIVE' || game.source !== 'IN_APP_COACHING') throw new Error('Start an active local two-player game first.');
    if (await db.get('SELECT 1 FROM casual_play WHERE game_id=?', [gameId])) throw new Error('A computer game cannot become a two-player game.');
    if (await db.get('SELECT 1 FROM game_moves WHERE game_id=?', [gameId])) throw new Error('Choose two players before the first move.');
    await db.run('INSERT INTO local_play(game_id,created_at) VALUES(?,?)', [gameId,this.d.time.nowIso()]);
  }
  async isLocal(gameId: string): Promise<boolean> { return !!await this.d.db.get('SELECT 1 FROM local_play WHERE game_id=?', [gameId]); }
  private async requireLocal(gameId: string): Promise<void> {
    if (!await this.isLocal(gameId)) throw new Error('This action is only for a local two-player game.');
  }
  async commit(input: CommitMoveInput): Promise<CommitMoveResult> {
    await this.requireLocal(input.gameId); return this.d.gameCore.commitLocalPly(input);
  }
  async finish(gameId: string, outcome: LocalOutcome): Promise<void> {
    await this.requireLocal(gameId);
    if (outcome.kind !== 'DRAW' && (outcome.kind !== 'RESIGN' || !['WHITE','BLACK'].includes(outcome.side))) throw new Error('Choose a draw or the side that resigns.');
    await this.d.gameCore.finishLocalGame(gameId, outcome);
  }
}
