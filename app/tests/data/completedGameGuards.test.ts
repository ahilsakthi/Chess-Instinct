import { freshDb } from '../shared/testDb';
import { GameService } from '../../src/services/gameService';
import { FakeEngine, FakeTime, fakeDrawRules, seqIds } from './helpers';

async function fixture(playerColor: 'WHITE' | 'BLACK' = 'WHITE') {
  const db = await freshDb(); const time = new FakeTime();
  const games = new GameService({ db, time, engine: new FakeEngine(time), drawRules: fakeDrawRules(), ids: seqIds('guards') });
  const { game } = await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor, timeControl: { initialSec: 600, incrementSec: 0 } });
  return { db, games, game };
}

it('refuses appending a move to a completed local game but preserves finished external imports', async () => {
  const { db, games, game } = await fixture();
  try {
    await games.resign(game.gameId);
    const insert = "INSERT INTO game_moves(id,game_id,ply,side,fen_before,fen_after,uci,san) VALUES('late',?,1,'WHITE',?,?,'e2e4','e4')";
    await expect(db.run(insert, [game.gameId, game.fen, game.fen])).rejects.toThrow(/completed local game/i);
    await expect(db.run("UPDATE games SET source='OTB_PGN_UPLOAD' WHERE id=?", [game.gameId])).rejects.toThrow(/relabelled/i);
    const external: Record<string, unknown> = { ...(await db.get<Record<string, unknown>>('SELECT * FROM games WHERE id=?', [game.gameId]))!, id: 'external', source: 'OTB_PGN_UPLOAD' };
    const keys = Object.keys(external);
    await db.run(`INSERT INTO games(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, keys.map((key) => external[key]));
    await expect(db.run(insert, ['external', game.fen, game.fen])).resolves.toMatchObject({ changes: 1 });
  } finally { await db.close(); }
});

it('refuses a future running-clock timestamp even when a paused clock resumes', async () => {
  const { db, games, game } = await fixture();
  try {
    await games.onAppPause();
    await expect(db.run('UPDATE games SET clock_running_since=? WHERE id=?', [new Date(Date.now() + 60_000).toISOString(), game.gameId])).rejects.toThrow(/future/i);
  } finally { await db.close(); }
});

it.each(['WHITE', 'BLACK'] as const)('permits the approved narrow Abort before the %s player makes a move', async (color) => {
  const { db, game } = await fixture(color);
  try {
    await expect(db.run("UPDATE games SET status='COMPLETED',result='*',termination_reason='ABORT_BEFORE_FIRST_MOVE',clock_running_since=NULL WHERE id=?", [game.gameId])).resolves.toMatchObject({ changes: 1 });
    expect(await db.get('SELECT status,result FROM games WHERE id=?', [game.gameId])).toEqual({ status: 'COMPLETED', result: '*' });
    await expect(db.run("UPDATE games SET status='ACTIVE' WHERE id=?", [game.gameId])).rejects.toThrow();
  } finally { await db.close(); }
});

it('refuses Abort after a player move and never deletes committed moves', async () => {
  const { db, games, game } = await fixture();
  try {
    await games.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'played' });
    await expect(db.run("UPDATE games SET status='COMPLETED',result='*',termination_reason='ABORT_BEFORE_FIRST_MOVE',clock_running_since=NULL WHERE id=?", [game.gameId])).rejects.toThrow();
    expect(await db.get('SELECT COUNT(*) count FROM game_moves WHERE game_id=?', [game.gameId])).toEqual({ count: 2 });
  } finally { await db.close(); }
});
