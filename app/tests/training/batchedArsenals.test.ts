import { DEFAULT_ARSENALS } from '../../src/data/defaultArsenals';
import { createRepertoire, ensureDefaultArsenals, importRepertoirePgn } from '../../src/domain/srsScheduler';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import type { Db } from '../../src/shared/platform';

test('default batch matches the complete manual import with bounded database calls', async () => {
  const db = await freshDb(), reference = await freshDb();
  const ids = seqIds(), time = new FakeTime();
  const calls: string[] = [];
  const measured = (raw: Db): Db => ({
    ...raw,
    get: (sql, params) => { calls.push(sql); return raw.get(sql, params); },
    run: (sql, params) => { calls.push(sql); return raw.run(sql, params); },
    transaction: fn => raw.transaction(tx => fn(measured(tx))),
  });
  try {
    for (const d of DEFAULT_ARSENALS) {
      const id = await createRepertoire(reference, ids, time, d);
      await importRepertoirePgn(reference, ids, time, id, d.pgn);
    }
    await ensureDefaultArsenals(measured(db), seqIds(), time);
    for (const name of ['repertoires', 'repertoire_nodes']) {
      const sql = 'SELECT * FROM ' + name + ' ORDER BY rowid';
      expect(await db.all(sql)).toEqual(await reference.all(sql));
    }
    expect(calls.filter(sql => sql.includes('SELECT id FROM repertoire_nodes')).length).toBe(0);
    expect(calls.filter(sql => sql.includes('INSERT INTO repertoire_nodes')).length).toBeLessThanOrEqual(8);
  } finally { await db.close(); await reference.close(); }
});

test('a failed starter node insert leaves no empty repertoire', async () => {
  const db = await freshDb();
  try {
    await db.exec("CREATE TRIGGER fail_node BEFORE INSERT ON repertoire_nodes BEGIN SELECT RAISE(ABORT,'failed node'); END;");
    await expect(ensureDefaultArsenals(db, seqIds(), new FakeTime())).rejects.toThrow('failed node');
    expect(await db.all('SELECT * FROM repertoires')).toEqual([]);
  } finally { await db.close(); }
});
