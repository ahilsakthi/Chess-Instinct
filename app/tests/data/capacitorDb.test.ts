// capacitorDb adapter against a mocked @capacitor-community/sqlite connection.
import { openCapacitorDb, type SqliteConnectionLike, type SqliteDbConnectionLike } from '../../src/data/capacitorDb';

function mockPlugin(opts: { fkOn?: boolean; rtOn?: boolean; existing?: boolean } = {}) {
  const log: string[] = [];
  const conn = {
    open: vi.fn(async () => { log.push('open'); }),
    close: vi.fn(async () => { log.push('close'); }),
    execute: vi.fn(async (sql: string, tx?: boolean) => { log.push(`execute:${sql}:${String(tx)}`); return { changes: { changes: 0 } }; }),
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      log.push(`query:${sql}${values?.length ? `:${JSON.stringify(values)}` : ''}`);
      if (sql.startsWith('PRAGMA foreign_keys;')) return { values: [{ foreign_keys: opts.fkOn === false ? 0 : 1 }] };
      if (sql.startsWith('PRAGMA recursive_triggers;')) return { values: [{ recursive_triggers: opts.rtOn === false ? 0 : 1 }] };
      if (sql.startsWith('SELECT')) return { values: [{ a: 1 }, { a: 2 }] };
      return { values: [] };
    }),
    run: vi.fn(async (sql: string, values?: unknown[], tx?: boolean) => { log.push(`run:${sql}:${JSON.stringify(values)}:${String(tx)}`); return { changes: { changes: 3, lastId: 7 } }; }),
    beginTransaction: vi.fn(async () => { log.push('BEGIN'); return {}; }),
    commitTransaction: vi.fn(async () => { log.push('COMMIT'); return {}; }),
    rollbackTransaction: vi.fn(async () => { log.push('ROLLBACK'); return {}; }),
    getUrl: vi.fn(async () => ({ url: 'file:///data/user/0/app/databases/forgeSQLite.db' })),
  };
  const sqlite = {
    checkConnectionsConsistency: vi.fn(async () => ({ result: true })),
    isConnection: vi.fn(async () => ({ result: !!opts.existing })),
    retrieveConnection: vi.fn(async () => conn),
    createConnection: vi.fn(async () => conn),
    closeConnection: vi.fn(async () => { log.push('closeConnection'); }),
  };
  return { log, conn, sqlite: sqlite as unknown as SqliteConnectionLike, raw: sqlite, connTyped: conn as unknown as SqliteDbConnectionLike };
}

describe('capacitorDb', () => {
  it('opens a new connection and sets foreign_keys + recursive_triggers + WAL before anything else', async () => {
    const m = mockPlugin();
    await openCapacitorDb({ sqlite: m.sqlite, database: 'forge' });
    expect(m.raw.createConnection).toHaveBeenCalledWith('forge', false, 'no-encryption', 1, false);
    expect(m.log.slice(0, 6)).toEqual(['open', 'execute:PRAGMA foreign_keys = ON;:false', 'execute:PRAGMA recursive_triggers = ON;:false', 'query:PRAGMA journal_mode = WAL;', 'query:PRAGMA foreign_keys;', 'query:PRAGMA recursive_triggers;']);
  });

  it('re-uses an existing connection', async () => {
    const m = mockPlugin({ existing: true });
    await openCapacitorDb({ sqlite: m.sqlite, database: 'forge' });
    expect(m.raw.retrieveConnection).toHaveBeenCalledWith('forge', false);
    expect(m.raw.createConnection).not.toHaveBeenCalled();
  });

  it('fails loudly if foreign keys cannot be enabled', async () => {
    const m = mockPlugin({ fkOn: false });
    await expect(openCapacitorDb({ sqlite: m.sqlite, database: 'forge' })).rejects.toThrow(/foreign_keys/);
  });

  it('fails loudly if recursive_triggers cannot be enabled (REPLACE would skip the DELETE guards)', async () => {
    const m = mockPlugin({ rtOn: false });
    await expect(openCapacitorDb({ sqlite: m.sqlite, database: 'forge' })).rejects.toThrow(/recursive_triggers/);
  });

  it('maps run/all/get/exec with the plugin auto-transaction disabled', async () => {
    const m = mockPlugin();
    const db = await openCapacitorDb({ sqlite: m.sqlite, database: 'forge' });
    expect(await db.run('UPDATE t SET a = ?', [1])).toEqual({ changes: 3 });
    expect(m.log).toContain('run:UPDATE t SET a = ?:[1]:false');
    expect(await db.all('SELECT a FROM t WHERE b = ?', ['x'])).toEqual([{ a: 1 }, { a: 2 }]);
    expect(await db.get('SELECT a FROM t')).toEqual({ a: 1 });
    await db.exec('CREATE TABLE x (a)');
    expect(m.log).toContain('execute:CREATE TABLE x (a):false');
  });

  it('transactions commit, nest into the outer one, and roll back on throw', async () => {
    const m = mockPlugin();
    const db = await openCapacitorDb({ sqlite: m.sqlite, database: 'forge' });
    m.log.length = 0;
    const out = await db.transaction(async (tx = db) => {
      await tx.run('INSERT 1');
      return tx.transaction(async (nested = tx) => { await nested.run('INSERT 2'); return 42; });
    });
    expect(out).toBe(42);
    expect(m.log.filter((l) => ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(l))).toEqual(['BEGIN', 'COMMIT']);
    m.log.length = 0;
    await expect(db.transaction(async (tx = db) => { await tx.run('INSERT 3'); throw new Error('fail'); })).rejects.toThrow('fail');
    expect(m.log.filter((l) => ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(l))).toEqual(['BEGIN', 'ROLLBACK']);
  });

  it('exportBytes checkpoints the WAL and reads the file behind getUrl()', async () => {
    const m = mockPlugin();
    const readFile = vi.fn(async () => new Uint8Array([83, 81, 76]));
    const db = await openCapacitorDb({ sqlite: m.sqlite, database: 'forge', readFile });
    expect(await db.exportBytes()).toEqual(new Uint8Array([83, 81, 76]));
    expect(m.log).toContain('query:PRAGMA wal_checkpoint(TRUNCATE);');
    expect(readFile).toHaveBeenCalledWith('file:///data/user/0/app/databases/forgeSQLite.db');
    await expect(db.transaction((tx = db) => tx.exportBytes())).rejects.toThrow(/inside a transaction/);
  });

  it('a failed BEGIN does not cause the next transaction to run without BEGIN', async () => {
    const m = mockPlugin();
    const db = await openCapacitorDb({ sqlite: m.sqlite, database: 'forge' });
    m.conn.beginTransaction.mockRejectedValueOnce(new Error('busy'));
    await expect(db.transaction(async () => 1)).rejects.toThrow('busy');
    m.log.length = 0;
    await db.transaction(async (tx = db) => { await tx.run('INSERT recovered'); });
    expect(m.log).toEqual(['BEGIN', 'run:INSERT recovered:[]:false', 'COMMIT']);
  });

  it('queues unrelated writes and transactions after rollback rather than absorbing them', async () => {
    const m = mockPlugin();
    const db = await openCapacitorDb({ sqlite: m.sqlite, database: 'forge' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const inside = new Promise<void>((resolve) => { started = resolve; });
    m.log.length = 0;
    const failed = db.transaction(async (tx = db) => { await tx.run('INSERT rolled_back'); started(); await gate; throw new Error('rollback'); });
    const rejection = expect(failed).rejects.toThrow('rollback');
    await inside;
    const write = db.run('INSERT survives');
    const next = db.transaction(async (tx = db) => { await tx.run('INSERT next'); });
    await Promise.resolve();
    release();
    await rejection;
    await Promise.all([write, next]);
    expect(m.log).toEqual(['BEGIN', 'run:INSERT rolled_back:[]:false', 'ROLLBACK', 'run:INSERT survives:[]:false', 'BEGIN', 'run:INSERT next:[]:false', 'COMMIT']);
  });

  it('refuses using a captured transaction handle after its callback completes', async () => {
    const m = mockPlugin();
    const db = await openCapacitorDb({ sqlite: m.sqlite, database: 'forge' });
    let captured = db;
    await db.transaction(async (tx = db) => { captured = tx; });
    await expect(captured.run('INSERT too_late')).rejects.toThrow(/transaction.*finished/i);
  });

  it('close closes the db and the plugin connection once', async () => {
    const m = mockPlugin();
    const db = await openCapacitorDb({ sqlite: m.sqlite, database: 'forge' });
    await db.close();
    await db.close();
    expect(m.conn.close).toHaveBeenCalledTimes(1);
    expect(m.raw.closeConnection).toHaveBeenCalledWith('forge', false);
    await expect(db.run('SELECT 1')).rejects.toThrow(/closed/);
  });
});

describe('capacitorDb.exec statement splitting', () => {
  it('sends one cleaned, non-empty statement per execute() call', async () => {
    const m = mockPlugin();
    const db = await openCapacitorDb({ sqlite: m.sqlite, database: 'forge' });
    m.conn.execute.mockClear();
    await db.exec('-- c\nCREATE TABLE a (x);\n;\nCREATE TRIGGER t BEFORE DELETE ON a BEGIN SELECT 1; END;\n');
    const sent = m.conn.execute.mock.calls.map((c) => c[0]);
    expect(sent).toEqual(['CREATE TABLE a (x)', 'CREATE TRIGGER t BEFORE DELETE ON a BEGIN SELECT 1; END']);
  });
});
