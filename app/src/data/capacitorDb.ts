// Production Db adapter over @capacitor-community/sqlite (8.x). Tests use a mocked plugin object.
// Only method names that exist in the plugin's own TypeScript definitions are used
// (ISQLiteConnection / ISQLiteDBConnection in node_modules/@capacitor-community/sqlite/dist/esm/definitions.d.ts).
import type { ISQLiteConnection, ISQLiteDBConnection } from '@capacitor-community/sqlite';
import type { Db } from '../shared/platform';
import { splitSqlStatements } from './sqlSplit';
import { serializeDb } from './serializedDb';

/** The subset of SQLiteConnection this adapter needs (lets tests pass a small fake). */
export type SqliteConnectionLike = Pick<
  ISQLiteConnection,
  'checkConnectionsConsistency' | 'isConnection' | 'retrieveConnection' | 'createConnection' | 'closeConnection'
>;
/** The subset of SQLiteDBConnection this adapter needs. */
export type SqliteDbConnectionLike = Pick<
  ISQLiteDBConnection,
  'open' | 'close' | 'execute' | 'executeSet' | 'query' | 'run' | 'beginTransaction' | 'commitTransaction' | 'rollbackTransaction' | 'getUrl'
>;

export interface CapacitorDbOptions {
  /** `new SQLiteConnection(CapacitorSQLite)` in production. */
  sqlite: SqliteConnectionLike;
  /** Database name (the plugin stores it as `<name>SQLite.db`). */
  database: string;
  /**
   * Reads the raw database file given the plugin's `getUrl()` result (a `file://` URL on Android).
   * Default: `Capacitor.convertFileSrc(url)` + `fetch` (served by the Capacitor WebView local server).
   */
  readFile?: (fileUrl: string) => Promise<Uint8Array>;
}

async function defaultReadFile(fileUrl: string): Promise<Uint8Array> {
  const { Capacitor } = await import('@capacitor/core');
  const res = await fetch(Capacitor.convertFileSrc(fileUrl));
  if (!res.ok) throw new Error(`capacitorDb: cannot read database file (HTTP ${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Opens (or re-uses) a plugin connection, enables foreign keys + WAL, and returns a Db.
 * Statements are sent with the plugin's per-call auto-transaction turned OFF (`transaction=false`)
 * because transactions are managed by serializeDb (only the callback's scoped handle joins a transaction).
 */
export async function openCapacitorDb(opts: CapacitorDbOptions): Promise<Db & { readonly openedVersion?: number }> {
  const { sqlite, database } = opts;
  const readFile = opts.readFile ?? defaultReadFile;

  await sqlite.checkConnectionsConsistency();
  const exists = (await sqlite.isConnection(database, false)).result === true;
  const conn: SqliteDbConnectionLike = exists
    ? await sqlite.retrieveConnection(database, false)
    : await sqlite.createConnection(database, false, 'no-encryption', 1, false);
  await conn.open();

  // Must be set on every open, outside any transaction (BRD §4 header).
  await conn.execute('PRAGMA foreign_keys = ON;\nPRAGMA recursive_triggers = ON;', false);
  await conn.query('PRAGMA journal_mode = WAL;'); // returns a row, so it goes through query()
  // One actual read from the just-opened connection, never a cached schema flag.
  const check = await conn.query('SELECT foreign_keys, recursive_triggers, user_version FROM pragma_foreign_keys(), pragma_recursive_triggers(), pragma_user_version()');
  const flags = check.values?.[0] as Record<string, unknown> | undefined;
  if (!flags || Number(flags.foreign_keys) !== 1) throw new Error('capacitorDb: PRAGMA foreign_keys could not be enabled');
  // Read back, like foreign_keys: a silently ignored pragma would let INSERT OR REPLACE skip the zero-takeback DELETE triggers.
  if (Number(flags.recursive_triggers) !== 1) throw new Error('capacitorDb: PRAGMA recursive_triggers could not be enabled');

  let closed = false;
  const ensureOpen = () => { if (closed) throw new Error('capacitorDb: connection is closed'); };

  const api: Db = {
    exclusive: (fn) => fn(api), // raw handle is private; serializeDb supplies the actual connection lease
    async exec(sql) {
      ensureOpen();
      // Android's UtilsSQLite splits exactly on semicolon + LF. Group only
      // simple, cleaned definitions, never triggers, comments or raw scripts.
      const group: string[] = [];
      const flush = async () => { if (group.length) await conn.execute(group.splice(0).join(';\n'), false); };
      for (const stmt of splitSqlStatements(sql)) {
        if (/^CREATE (?:TABLE|(?:UNIQUE )?INDEX) /i.test(stmt) && !/[;\r\n]|--/.test(stmt)) {
          group.push(stmt);
        } else {
          await flush();
          await conn.execute(stmt, false);
        }
      }
      await flush();
    },
    async runBatch(statements) {
      ensureOpen();
      // The outer restore owns BEGIN/COMMIT and all rollback decisions.
      await conn.executeSet(statements, false);
    },
    async run(sql, params = []) {
      ensureOpen();
      const r = await conn.run(sql, params as unknown[], false);
      return { changes: r.changes?.changes ?? 0 };
    },
    async all<T>(sql: string, params: unknown[] = []) {
      ensureOpen();
      const r = await conn.query(sql, params as unknown[]);
      return (r.values ?? []) as T[];
    },
    async get<T>(sql: string, params: unknown[] = []) { return (await api.all<T>(sql, params))[0]; },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      ensureOpen();
      await conn.beginTransaction();
      try {
        const out = await fn(api);
        await conn.commitTransaction();
        return out;
      } catch (e) {
        try { await conn.rollbackTransaction(); } catch { /* keep the original error */ }
        throw e;
      }
    },
    async exportBytes() {
      ensureOpen();
      // Fold the WAL into the main file so the file bytes are a complete database.
      await conn.query('PRAGMA wal_checkpoint(TRUNCATE);');
      const { url } = await conn.getUrl();
      if (!url) throw new Error('capacitorDb: plugin returned no database URL');
      return readFile(url);
    },
    async close() {
      if (closed) return;
      closed = true;
      await conn.close();
      await sqlite.closeConnection(database, false);
    },
  };
  return Object.assign(serializeDb(api), { openedVersion: Number(flags.user_version) });
}
