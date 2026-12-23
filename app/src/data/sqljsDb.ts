// sql.js adapter implementing Db — used by tests, tools (Node) and, on the device, to open backup bytes for restore
// (BackupService.openBytes). The live production database uses capacitorDb.ts.
import initSqlJs, { type Database, type SqlJsConfig } from 'sql.js';
import type { Db } from '../shared/platform';
import { serializeDb } from './serializedDb';

/** `config.locateFile` points the browser build at its bundled .wasm (see integration/nativeBootstrap.ts). */
export async function openSqlJsDb(bytes?: Uint8Array, config?: Partial<SqlJsConfig>): Promise<Db> {
  const SQL = await initSqlJs(config as SqlJsConfig | undefined);
  const db: Database = bytes ? new SQL.Database(bytes) : new SQL.Database();
  db.exec('PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;'); // recursive_triggers: REPLACE must fire the zero-takeback DELETE triggers
  const rt = db.exec('PRAGMA recursive_triggers;')[0]?.values[0]?.[0];
  if (Number(rt) !== 1) { db.close(); throw new Error('sqljsDb: PRAGMA recursive_triggers could not be enabled'); }
  const api: Db = {
    exclusive: (fn) => fn(api), // raw handle is private; serializeDb supplies the actual connection lease
    async exec(sql) { db.exec(sql); },
    async run(sql, params = []) { db.run(sql, params as never); return { changes: db.getRowsModified() }; },
    async all<T>(sql: string, params: unknown[] = []) {
      const st = db.prepare(sql);
      try {
        st.bind(params as never);
        // Column names are constant for a result set. Avoid decoding the same
        // strings across the WASM boundary for every lesson and puzzle row.
        const rows: T[] = [];
        if (!st.step()) return rows;
        const names = st.getColumnNames();
        do {
          const values = st.get();
          const row: Record<string, unknown> = {};
          for (let i = 0; i < names.length; i++) row[names[i]!] = values[i];
          rows.push(row as T);
        } while (st.step());
        return rows;
      } finally { st.free(); }
    },
    async get<T>(sql: string, params: unknown[] = []) { return (await api.all<T>(sql, params))[0]; },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      db.exec('BEGIN');
      try { const r = await fn(api); db.exec('COMMIT'); return r; }
      catch (e) { try { db.exec('ROLLBACK'); } catch { /* preserve original failure */ } throw e; }
    },
    async exportBytes() { return db.export(); },
    async close() { db.close(); },
  };
  return serializeDb(api);
}
