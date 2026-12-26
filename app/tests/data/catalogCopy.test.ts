import { vi } from 'vitest';
import { BackupService } from '../../src/services/backup';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { FakeTime, MemorySecretStore, seqIds } from './helpers';

it('combines small inserts in order without escaping the restore transaction', async () => {
  const src = await openSqlJsDb(), dst = await openSqlJsDb();
  try {
    for (const db of [src,dst]) await db.exec('CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER REFERENCES p(id), note TEXT);');
    await src.exec("INSERT INTO p VALUES(1); INSERT INTO c VALUES(1,NULL),(1,'♟');");
    const service = new BackupService({db:dst,time:new FakeTime(),ids:seqIds('copy'),secretStore:new MemorySecretStore(),openBytes:openSqlJsDb});
    let calls = 0;
    await dst.transaction(async tx => {
      tx.runBatch = async statements => {
        calls++;
        for (const row of statements) await tx.run(row.statement, row.values);
      };
      await service['copyAll'](src,['p','c'],tx);
    });
    expect(calls).toBe(1);
    expect(await dst.all('SELECT * FROM c')).toEqual(await src.all('SELECT * FROM c'));
  } finally { await src.close(); await dst.close(); }
});

for (const json of [true,false]) it('copies large puzzle pages exactly with JSON support ' + json, async () => {
  const src = await openSqlJsDb(), dst = await openSqlJsDb();
  try {
    for (const db of [src,dst]) await db.exec('CREATE TABLE puzzle_themes (puzzle_id TEXT, theme TEXT, PRIMARY KEY(theme,puzzle_id)) WITHOUT ROWID');
    await src.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<5000)
      INSERT INTO puzzle_themes SELECT printf('%05d',x),'♟ "fork" அரசன்' FROM n`);
    const get = dst.get.bind(dst);
    if (!json) vi.spyOn(dst,'get').mockImplementation(async (sql,args) => {
      if (sql.includes('json_each')) throw new Error('no such table: json_each');
      return get(sql,args);
    });
    const run = vi.spyOn(dst,'run');
    const service = new BackupService({db:dst, time:new FakeTime(), ids:seqIds('copy'), secretStore:new MemorySecretStore(),openBytes:openSqlJsDb});
    await service['copyAll'](src,['puzzle_themes'],dst);
    const query = 'SELECT * FROM puzzle_themes ORDER BY theme,puzzle_id';
    expect(await dst.all(query)).toEqual(await src.all(query));
    if (json) expect(run.mock.calls.length).toBeLessThan(6);
    else expect(run.mock.calls.every(([sql]) => !sql.includes('json_each'))).toBe(true);
  } finally { await src.close(); await dst.close(); }
});

it('binds unusual values and oversized puzzle rows without JSON conversion', async () => {
  const src = await openSqlJsDb(), dst = await openSqlJsDb();
  try {
    for (const db of [src,dst]) await db.exec('CREATE TABLE puzzles (puzzle_id TEXT, rating REAL, game_url TEXT)');
    const original = src.all.bind(src);
    const service = new BackupService({db:dst, time:new FakeTime(), ids:seqIds('copy'), secretStore:new MemorySecretStore(),openBytes:openSqlJsDb});
    const run = vi.spyOn(dst,'run');
    for (const [rating,url] of [[3.14159,null],[1,'a\u0000b'],[2,'a'.repeat(524288)]] as const) {
      // sql.js truncates NUL on read. Inject the intact native value at the source boundary.
      vi.spyOn(src,'all').mockImplementation(async (sql,args) => sql.includes('__backup_rowid')
        ? [{__backup_rowid:1,puzzle_id:'test',rating,game_url:url}] : original(sql,args));
      await service['copyAll'](src,['puzzles'],dst);
      expect(run.mock.calls.at(-1)?.[1]).toEqual(['test',rating,url]);
    }
  } finally { await src.close(); await dst.close(); }
});
