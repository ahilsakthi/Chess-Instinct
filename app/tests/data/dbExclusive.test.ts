import { expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';

it('holds a non-BEGIN lease through export and nested transactions, then expires every captured scope', async () => {
  const db = await freshDb(); let scope = db; let txScope = db;
  let release!: () => void; let inside!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { inside = resolve; });
  try {
    const lease = db.exclusive(async (locked) => {
      scope = locked;
      await locked.transaction(async (tx) => { txScope = tx; await tx.run("INSERT INTO player_profile(id,display_name) VALUES(1,'before')"); });
      expect((await locked.exportBytes()).length).toBeGreaterThan(1000);
      inside(); await gate;
      expect(await locked.get('SELECT display_name FROM player_profile')).toEqual({ display_name: 'before' });
    });
    await entered;
    const unrelated = db.run("UPDATE player_profile SET display_name='after'");
    release(); await lease; await unrelated;
    expect(await db.get('SELECT display_name FROM player_profile')).toEqual({ display_name: 'after' });
    await expect(scope.get('SELECT 1')).rejects.toThrow(/finished/);
    await expect(txScope.get('SELECT 1')).rejects.toThrow(/finished/);
  } finally { await db.close(); }
});

it('releases the lease after an export failure and rejects export from a transaction', async () => {
  const db = await freshDb();
  try {
    await expect(db.exclusive(async (locked) => { await locked.transaction((tx) => tx.exportBytes()); })).rejects.toThrow(/inside a transaction/);
    await expect(db.exclusive(async () => { throw new Error('export failed'); })).rejects.toThrow('export failed');
    await db.run("INSERT INTO player_profile(id,display_name) VALUES(1,'survives')");
    expect(await db.get('SELECT display_name FROM player_profile')).toEqual({ display_name: 'survives' });
  } finally { await db.close(); }
});
