import { PlayerProfileRepo } from '../../src/data/repositories/playerProfileRepo';
import { freshDb } from '../shared/testDb';

it('preserves independent setting changes made concurrently', async () => {
  const db = await freshDb();
  const repo = new PlayerProfileRepo(db);
  const now = '2026-12-11T13:00:00.000Z';
  try {
    await repo.ensure('Player', null, now);
    await Promise.all([
      repo.updateSettings({ board_theme: 'blue' }, now),
      repo.updateSettings({ sound_enabled: false }, now),
    ]);
    expect((await repo.get())?.settings).toMatchObject({ board_theme: 'blue', sound_enabled: false });
  } finally { await db.close(); }
});
