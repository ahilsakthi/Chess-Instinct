import { expect, it } from 'vitest';
import { cloudFixture } from './helpers';
import { AccountService, snapshotHash } from '../../src/services/accountService';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { freshDb } from '../shared/testDb';
import { MemorySecretStore } from '../data/helpers';
import { splitSnapshot } from '../../src/services/essentialSnapshot';
import { readSnapshotPayload } from '../../src/services/snapshotPayload';
it('resumes a remote catalogue after restart and fences incorrect downloads', async () => {
  const source = await cloudFixture();
  const db = await freshDb();
  const open = () => new AccountService({db, auth: source.auth, secrets: new MemorySecretStore(), createTempDb: bytes => openSqlJsDb(bytes)});
  try {
    await source.addGame();
    await source.db.run("INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes) VALUES('later','f','[]',1200,80,50,1,'[]')");
    const full = await source.accounts.capture();
    const ref = { id: 'remote', checksum: 'a'.repeat(64), baseHash: await snapshotHash(full) };
    const first = open();
    await first.signIn();
    await first.withAccount(async session => {
      const apply = await session.initialPull?.(true);
      expect(apply).toBeTypeOf('function');
      await apply!(splitSnapshot(full).essential, ref);
    });
    expect(await db.all('SELECT id FROM games')).toHaveLength(1);
    expect(await db.all("SELECT puzzle_id FROM puzzles WHERE puzzle_id='later'")).toHaveLength(0);
    expect(await db.all("SELECT * FROM cloud_outbox WHERE operation_key='catalogue'")).toHaveLength(1);
    await db.run('UPDATE player_profile SET calibrated_rating=1720');
    const resumed = open();
    const identity = await source.auth.restore();
    source.setIdentity(null);
    expect(await resumed.restore()).toBeNull();
    source.setIdentity({subject:'wrong', name:'Other'});
    await expect(resumed.signIn()).rejects.toThrow();
    expect(await resumed.current()).toBeNull();
    source.setIdentity({subject:'wrong', name:'Other'});
    expect(await resumed.restore()).toBeNull();
    source.setIdentity(identity);
    expect((await resumed.signIn()).playerId).toBe(full.playerId);
    await expect(resumed.capture()).rejects.toThrow('Puzzle restore is pending');
    resumed.loadRemoteCatalogue = async () => ({...full, playerId: 'wrong'});
    await expect(resumed.capture()).rejects.toThrow('Puzzle restore is pending');
    resumed.loadRemoteCatalogue = async () => ({...full, savedAt: '2025-01-01'});
    await expect(resumed.capture()).rejects.toThrow('Puzzle restore is pending');
    resumed.loadRemoteCatalogue = async (owner, pointer) => {
      expect(owner).toBe(full.playerId);
      expect(pointer).toEqual(ref);
      return full;
    };
    const recovered = await resumed.capture();
    expect(JSON.parse((await readSnapshotPayload(db, full.playerId))!)).toEqual(full);
    expect(recovered.rating).toBe(1720);
    expect(recovered.tables.puzzles).toEqual(full.tables.puzzles);
    expect(await db.all("SELECT * FROM cloud_outbox WHERE operation_key='catalogue'")).toHaveLength(0);
  } finally { await db.close(); await source.db.close(); }
});
