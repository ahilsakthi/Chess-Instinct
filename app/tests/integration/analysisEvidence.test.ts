import { importPgn } from '../../src/lichess/gamesSync';
import { AnalysisPipeline } from '../../src/services/analysisPipeline';
import { PlayerStatsService } from '../../src/services/playerStats';
import { FakeTime, seqIds, FakeEngine, fakeDrawRules } from '../data/helpers';
import { GameService } from '../../src/services/gameService';
import { CoachService } from '../../src/services/coachService';
import { freshDb } from '../shared/testDb';

it('leaves a live coaching move ungraded when it is outside the candidates and no reply is scored', async () => {
  const db = await freshDb();
  try {
    const time = new FakeTime(), ids = seqIds('live-evidence');
    const coach = new CoachService({ db, ids, analysis: { async analyse(fen) {
      return { fen, depth: 20, engine: 'STOCKFISH_WASM', lines: fen.split(' ')[1] === 'w'
        ? [{ moves: ['e2e4'], cp: 25, mate: null, multipv: 1, depth: 20 }] : [] };
    } } });
    const service = new GameService({ db, ids, time, engine: new FakeEngine(time), drawRules: fakeDrawRules(), coach });
    const { game } = await service.createGame({ mode: 'COACHING', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE', timeControl: { initialSec: 60, incrementSec: 2 } });
    const result = await service.commitMove({ gameId: game.gameId, uci: 'a2a3', clientMoveId: 'first' });
    expect(result.engineReply).toBeTruthy();
    expect(await db.get('SELECT mistake_tier, win_prob_drop FROM game_moves WHERE ply = 1')).toEqual({ mistake_tier: null, win_prob_drop: null });
    expect(await db.all('SELECT * FROM coaching_autopsies')).toHaveLength(0);
  } finally { await db.close(); }
});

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
