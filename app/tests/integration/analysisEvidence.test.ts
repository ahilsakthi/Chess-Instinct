import { importPgn } from '../../src/lichess/gamesSync';
import { AnalysisPipeline } from '../../src/services/analysisPipeline';
import { PlayerStatsService } from '../../src/services/playerStats';
import { FakeTime, seqIds } from '../data/helpers';
import { freshDb } from '../shared/testDb';

it.each(['missing', 'unusable reply'] as const)('does not turn %s engine evidence into a Best grade or accuracy', async (failure) => {
  const db = await freshDb();
  try {
    const time = new FakeTime(), ids = seqIds('engine-evidence');
    const imported = await importPgn(db, '[Result "1-0"]\n\n1. d4 1-0', { playerColor: 'WHITE' }, { ids, time });
    const gameId = imported.gameIds[0]!;
    expect(imported.errors).toEqual([]);
    let valid = false;
    const pipeline = new AnalysisPipeline({ db, time, ids, analysis: { async analyse(fen, limits) {
      const white = fen.split(' ')[1] === 'w';
      const move = white ? 'e2e4' : valid ? 'd7d5' : 'e2e4';
      const depth = limits.depth ?? 18;
      return { fen, depth, engine: 'STOCKFISH_WASM', lines: failure === 'missing' && !valid ? []
        : [{ moves: [move], cp: white ? 25 : -20, mate: null, multipv: 1, depth }] };
    } }, coach: { async autopsy() { throw new Error('Unexpected autopsy'); }, async saveAutopsy() { throw new Error('Unexpected save'); } },
      journal: { async createFromMove() { throw new Error('Unexpected journal item'); } } });

    const failed = await pipeline.analyseGame(gameId);
    expect(failed).toMatchObject({ outcome: 'FAILED', error: expect.stringMatching(/verified engine score/i) });
    expect(await db.get('SELECT mistake_tier, win_prob_drop FROM game_moves WHERE game_id=?', [gameId]))
      .toEqual({ mistake_tier: null, win_prob_drop: null });
    const stats = new PlayerStatsService({ db, time });
    expect((await stats.snapshot()).games[0]).toMatchObject({ accuracy: null, analysedMoves: 0, totalOwnMoves: 1 });

    valid = true;
    expect(await pipeline.retryFailed({ gameId })).toEqual([expect.objectContaining({ outcome: 'DONE' })]);
    expect((await stats.snapshot()).games[0]).toMatchObject({ accuracy: expect.any(Number), analysedMoves: 1, totalOwnMoves: 1 });
  } finally { await db.close(); }
});
