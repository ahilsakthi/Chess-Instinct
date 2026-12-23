import { openSqlJsDb } from '../../src/data/sqljsDb';

it('reads independent restore rows with aliases, nulls, Unicode and binary data', async () => {
  const db = await openSqlJsDb();
  try {
    const rows = await db.all("SELECT ? AS label, NULL AS n, x'0001' AS data UNION ALL SELECT ?, 2.5, x'fe'", ['♟', '王']);
    expect(rows).toEqual([
      { label: '♟', n: null, data: new Uint8Array([0, 1]) },
      { label: '王', n: 2.5, data: new Uint8Array([254]) },
    ]);
    expect(await db.all('SELECT 1 AS other WHERE 0')).toEqual([]);
    expect(await db.get('SELECT 1 AS other')).toEqual({ other: 1 });
  } finally { await db.close(); }
});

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
