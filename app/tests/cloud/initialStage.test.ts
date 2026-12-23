import { vi } from 'vitest';
import { freshDb } from '../shared/testDb';
import { AccountService, stablePlayerId } from '../../src/services/accountService';
import { BackupService, unpackBackup, withRestoreInsertGuards } from '../../src/services/backup';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';

it('only suspends historical insert guards for populated tables and reinstates them on failure', async () => {
  const db = await freshDb();
  const names = async () => (await db.all<{name:string}>("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name")).map(row => row.name);
  try {
    const before = await names();
    expect(before).toContain('trg_completed_local_no_append');
    await expect(withRestoreInsertGuards(db, async () => {
      expect(await names()).toEqual(before.filter(name => name !== 'trg_completed_local_no_append'));
      throw new Error('copy failed');
    }, new Set(['game_moves']))).rejects.toThrow('copy failed');
    expect(await names()).toEqual(before);
  } finally { await db.close(); }
});

it('passes fresh SQLite bytes and their checksum directly through the full restore verifier', async () => {
  const db = await freshDb();
  const identity = { subject: 'initial-stage', name: 'Test' };
  const service = new AccountService({
    db, time: new FakeTime(), ids: seqIds('stage'), secrets: new MemorySecretStore(),
    createTempDb: bytes => openSqlJsDb(bytes),
    auth: { async signIn() { return identity; }, async restore() { return identity; },
      async signOut() {}, async request() { throw new Error('Unexpected network request'); } },
  });
  const verify = vi.spyOn(BackupService.prototype, 'restoreBackup');
  try {
    await db.run("INSERT INTO player_profile(id,display_name,calibrated_rating) VALUES(1,'Legacy',1812)");
    await db.run("INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes,opening_tags) VALUES('one','start','[]',1200,88,71,35,'[]','[]')");
    await service.signIn({ adoptLocalData: false, expectedPlayerId: await stablePlayerId(identity.subject) });
    const incoming = await service.capture();
    await service.withAccount(async session => {
      const apply = await session.initialPull!();
      expect(apply).toBeDefined();
      await apply!(incoming);
    });
    const [bytes, manifest] = verify.mock.calls.at(-1)!;
    expect(unpackBackup(bytes) === null).toBe(true);
    expect(manifest?.sha256).toMatch(/^[a-f0-9]{64}$/i);
  } finally { verify.mockRestore(); await db.close(); }
});
