import { openSqlJsDb } from '../../src/data/sqljsDb';

it('sql.js isolates an unrelated write from a transaction that rolls back', async () => {
  const db = await openSqlJsDb();
  try {
    await db.exec('CREATE TABLE t (value TEXT)');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const inside = new Promise<void>((resolve) => { started = resolve; });
    const failed = db.transaction(async (tx = db) => { await tx.run("INSERT INTO t VALUES ('discard')"); started(); await gate; throw new Error('rollback'); });
    const rejection = expect(failed).rejects.toThrow('rollback');
    await inside;
    const survives = db.run("INSERT INTO t VALUES ('survive')");
    await Promise.resolve();
    release();
    await rejection;
    await survives;
    expect(await db.all('SELECT value FROM t')).toEqual([{ value: 'survive' }]);
  } finally { await db.close(); }
});
