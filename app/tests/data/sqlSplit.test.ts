// The Android SQLite plugin re-splits every execute() string with its own naive splitter, which produces empty
// statements (-> "Execute: not an error (code 0)" at app start). Only clean definitions may be grouped.
import { openCapacitorDb, type SqliteConnectionLike } from '../../src/data/capacitorDb';
import { splitSqlStatements } from '../../src/data/sqlSplit';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { migrate, SCHEMA_VERSION } from '../../src/data/migrate';

const migrationFiles = import.meta.glob<string>('../../src/data/migrations/*.sql', { eager: true, query: '?raw', import: 'default' });
const migrations = Object.keys(migrationFiles).sort().map((file) => migrationFiles[file]!);

// Faithful port of the plugin's UtilsSQLite.getStatementsArray (what execute() does to its input).
function pluginSplit(sql: string): string[] {
  let arr = sql.replace(/end;/g, 'END;').split(';\n').map((x) => x.trim());
  while (arr.includes('END')) { const i = arr.indexOf('END'); arr[i - 1] = `${arr[i - 1] ?? ''}; END`; arr.splice(i, 1); }
  arr = arr.map((piece) => piece.split('\n').map((l) => { const i = l.trim().indexOf('--'); return (i > -1 ? l.trim().slice(0, i) : l.trim()); }).filter(Boolean).join(' '));
  if (arr.length && (arr[arr.length - 1] ?? '').trim() === '') arr.pop();
  return arr;
}

describe('splitSqlStatements', () => {
  it('preserves all migrations through the native adapter and Android splitter', async () => {
    const db = await openSqlJsDb();
    const received: string[] = [];
    let calls = 0;
    const connection = {
      open: async () => undefined,
      execute: async (sql: string) => {
        calls++;
        for (const piece of pluginSplit(sql)) {
          received.push(piece);
          await db.exec(piece);
        }
      },
      query: async (sql: string) => ({ values: await db.all(sql) }),
      beginTransaction: () => db.exec('BEGIN'),
      commitTransaction: () => db.exec('COMMIT'),
      rollbackTransaction: () => db.exec('ROLLBACK'),
    };
    try {
      const native = await openCapacitorDb({
        database: 'test',
        sqlite: {
          checkConnectionsConsistency: async () => ({ result: true }),
          isConnection: async () => ({ result: false }),
          createConnection: async () => connection,
        } as unknown as SqliteConnectionLike,
      });
      expect(native.openedVersion).toBe(0);
      received.length = 0;
      calls = 0;
      expect(await migrate(native)).toBe(SCHEMA_VERSION);
      expect(received).toEqual(migrations.flatMap((script, index) =>
        [...splitSqlStatements(script).flatMap(pluginSplit), 'PRAGMA user_version = ' + (index + 1)]));
      expect(calls).toBeLessThan(received.length);
      expect(await native.get('PRAGMA user_version')).toEqual({ user_version: SCHEMA_VERSION });
      expect(await native.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally { await db.close(); }
  });
  it('splits plain statements and drops empties and comments', () => {
    expect(splitSqlStatements('-- hi\nCREATE TABLE a (x);\n\n;\n/* c; */ INSERT INTO a VALUES (1);')).toEqual(['CREATE TABLE a (x)', 'INSERT INTO a VALUES (1)']);
  });
  it('keeps semicolons, -- and end; inside string literals', () => {
    expect(splitSqlStatements("INSERT INTO a VALUES ('x; -- y end;');SELECT 'it''s;'")).toEqual(["INSERT INTO a VALUES ('x; -- y end;')", "SELECT 'it''s;'"]);
  });
  it('preserves whitespace inside literals and quoted identifiers', async () => {
    const script = "CREATE TABLE a (\"two  words\" TEXT); INSERT INTO a VALUES ('two  spaces\nand a tab\t!');";
    const db = await openSqlJsDb();
    try {
      for (const statement of splitSqlStatements(script)) await db.exec(statement);
      expect(await db.get('SELECT "two  words" AS value FROM a')).toEqual({ value: 'two  spaces\nand a tab\t!' });
    } finally { await db.close(); }
  });
  it('does not close a trigger at a qualified END identifier', async () => {
    const script = 'CREATE TABLE a (end INTEGER); CREATE TABLE history (value INTEGER); CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO history VALUES (NEW.end); INSERT INTO history VALUES (CASE WHEN NEW.end > 1 THEN 2 ELSE 0 END); END; INSERT INTO a VALUES (3);';
    const db = await openSqlJsDb();
    try {
      for (const statement of splitSqlStatements(script)) await db.exec(statement);
      expect(await db.all('SELECT value FROM history')).toEqual([{ value: 3 }, { value: 2 }]);
    } finally { await db.close(); }
  });
  it('keeps a trigger body as one statement', () => {
    const t = 'CREATE TRIGGER g BEFORE DELETE ON a BEGIN SELECT RAISE(ABORT,\'no\'); SELECT 1; END;\nSELECT 2;';
    const out = splitSqlStatements(t);
    expect(out).toHaveLength(2);
    expect(out[0]!.startsWith('CREATE TRIGGER g')).toBe(true);
    expect(out[0]!.endsWith('END')).toBe(true);
  });
  it('throws on an unterminated quote or trigger', () => {
    expect(() => splitSqlStatements("SELECT 'a")).toThrow();
    expect(() => splitSqlStatements('CREATE TRIGGER g BEFORE DELETE ON a BEGIN SELECT 1;')).toThrow();
  });
  it('every migration statement is non-empty and survives the plugin splitter as exactly one non-empty piece', () => {
    expect(migrations).toHaveLength(SCHEMA_VERSION);
    for (const [n, sql] of migrations.entries()) {
      const stmts = splitSqlStatements(sql);
      expect(stmts.length, `migration ${n + 1}`).toBeGreaterThan(0);
      for (const s of stmts) {
        expect(s.trim().length).toBeGreaterThan(0);
        const pieces = pluginSplit(s);
        expect(pieces.filter((p) => p.trim() !== '' && p.trim() !== ';'), `migration ${n + 1}: ${s.slice(0, 50)}`).toHaveLength(1);
        expect(pieces.every((p) => p.trim() !== '' && p.trim() !== ';')).toBe(true);
      }
    }
  });
  it('running the split statements one by one yields the same schema version as migrate()', async () => {
    const db = await openSqlJsDb();
    for (const sql of migrations) for (const statement of splitSqlStatements(sql)) await db.exec(statement);
    await db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    const ref = await openSqlJsDb();
    await migrate(ref);
    const names = (d: typeof db) => d.all<{ name: string }>("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
    expect(await names(db)).toEqual(await names(ref));
  });
});
