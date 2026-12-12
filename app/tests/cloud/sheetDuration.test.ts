import { importPgn } from '../../src/lichess/gamesSync';
import { GoogleCloudService } from '../../src/services/googleCloud';
import { seqIds } from '../data/helpers';
import { cloudFixture } from './helpers';

it('writes game minutes only when every recorded move has a known duration', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    const ids = seqIds('timed');
    const add = async (opponent: string, moves: string) => {
      const pgn = `[White "Player"]\n[Black "${opponent}"]\n[Result "1-0"]\n[TimeControl "600+0"]\n\n${moves} 1-0`;
      const imported = await importPgn(f.db, pgn, { playerName: 'Player' }, { ids, time: f.time });
      expect(imported.errors).toEqual([]);
      expect(imported.gameIds).toHaveLength(1);
      await cloud.enqueueGame(imported.gameIds[0]!);
    };

    await add('Full clocks', '1. e4 {[%clk 0:09:30]} e5 {[%clk 0:09:15]}');
    await add('Partial clocks', '1. e4 {[%clk 0:09:30]} e5');
    await add('No clocks', '1. e4 e5');
    await cloud.enqueueGame(await f.addGame());
    await add('Zero recorded time', '1. e4 {[%clk 0:10:00]} e5 {[%clk 0:10:00]}');

    await cloud.sync();
    expect(cloud.status().phase).toBe('IDLE');
    const rows = f.server.rows('2026-12');
    expect(rows).toHaveLength(6);
    const games = rows.slice(1);
    expect(games.find((row) => row[5] === 0)?.[7]).toBe('');
    expect(Object.fromEntries(games.filter((row) => row[5] !== 0).map((row) => [row[3], row[7]]))).toEqual({
      'Full clocks': 1.3,
      'Partial clocks': '',
      'No clocks': '',
      'Zero recorded time': 0,
    });
  } finally {
    await f.db.close();
  }
});
