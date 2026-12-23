import { prepareRestoreDb } from '../../src/data/prepareRestoreDb';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { SCHEMA_VERSION } from '../../src/data/migrate';

it('prepares an empty schema once and never replaces a supplied backup', async () => {
  const stage = prepareRestoreDb(openSqlJsDb);
  const original = await openSqlJsDb();
  await original.exec('CREATE TABLE marker(id INTEGER); INSERT INTO marker VALUES (42)');
  const bytes = await original.exportBytes();
  await original.close();
  await Promise.all([stage.warm(), stage.warm()]);
  const backup = await stage.open(bytes);
  const empty = await stage.open();
  const next = await stage.open();
  try {
    expect(await backup.get('SELECT id FROM marker')).toEqual({id:42});
    expect(await empty.get('PRAGMA user_version')).toEqual({user_version:SCHEMA_VERSION});
    expect(await empty.get('SELECT COUNT(*) AS n FROM games')).toEqual({n:0});
    expect(await empty.get('PRAGMA foreign_keys')).toEqual({foreign_keys:1});
    expect(await next.get('PRAGMA user_version')).toEqual({user_version:0});
  } finally { await Promise.all([empty.close(), backup.close(), next.close()]); }
});

it('falls back to a clean database if speculative creation fails', async () => {
  let first = true;
  const stage = prepareRestoreDb(async bytes => {
    if (first) { first = false; throw new Error('warmup failed'); }
    return openSqlJsDb(bytes);
  });
  const warm = stage.warm();
  const opening = stage.open();
  await expect(warm).rejects.toThrow('warmup failed');
  const db = await opening;
  try { expect(await db.get('PRAGMA user_version')).toEqual({user_version:0}); }
  finally { await db.close(); }
});
