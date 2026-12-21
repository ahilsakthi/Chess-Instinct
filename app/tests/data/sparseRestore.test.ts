import { vi } from 'vitest';
import { freshDb } from '../shared/testDb';
import { wipeAllTables, listTables } from '../../src/services/backup';

it('clears sparse profiles without issuing a separate DELETE per empty table', async () => {
  const db = await freshDb();
  try {
    await db.run("INSERT INTO player_profile(id,display_name,reported_lichess_rapid) VALUES(1,'Player',1608)");
    await db.transaction(async tx => {
      const run = vi.spyOn(tx, 'run');
      await wipeAllTables(tx, await listTables(tx));
      expect(await tx.get('SELECT id FROM player_profile')).toBeFalsy();
      expect(run.mock.calls.filter(([sql]) => sql.startsWith('DELETE')).length).toBe(1);
      expect(await tx.get("SELECT 1 FROM sqlite_master WHERE name='trg_wp_no_delete_locked_set'")).toBeTruthy();
    });
  } finally { await db.close(); }
});
