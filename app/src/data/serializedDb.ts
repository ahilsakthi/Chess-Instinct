import type { Db } from '../shared/platform';

/**
 * A connection has one transaction at a time. Ownership belongs to the callback's handle, never to a
 * global depth counter: an unrelated async writer must wait instead of joining somebody else's rollback.
 * `raw` is private to this wrapper and must not escape to callers.
 */
export function serializeDb(raw: Db): Db {
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(async () => {
      if (closed) throw new Error('Database connection is closed');
      return work();
    });
    queue = next.catch(() => undefined);
    return next;
  };
  const scoped = async <T>(insideTransaction: boolean, fn: (handle: Db) => Promise<T>): Promise<T> => {
    let active = true;
    const within = async <R>(work: () => Promise<R>): Promise<R> => {
      if (!active) throw new Error('Database transaction or exclusive lease has finished');
      return work();
    };
    const handle: Db = {
      exec: (sql) => within(() => raw.exec(sql)),
      run: (sql, params) => within(() => raw.run(sql, params)),
      ...(insideTransaction && raw.runBatch ? {
        runBatch: statements => within(() => raw.runBatch!(statements)),
      } : {}),
      all: <R>(sql: string, params?: unknown[]) => within(() => raw.all<R>(sql, params)),
      get: <R>(sql: string, params?: unknown[]) => within(() => raw.get<R>(sql, params)),
      exclusive: <R>(nested: (locked: Db) => Promise<R>) => within(() => nested(handle)),
      transaction: <R>(nested: (tx: Db) => Promise<R>) => within(() => insideTransaction ? nested(handle) : raw.transaction(() => scoped(true, nested))),
      exportBytes: () => within(async () => { if (insideTransaction) throw new Error('exportBytes() cannot run inside a transaction'); return raw.exportBytes(); }),
      async close() { throw new Error('Cannot close a database inside a transaction or exclusive lease'); },
    };
    try { return await fn(handle); } finally { active = false; }
  };
  const api: Db = {
    exec: (sql) => enqueue(() => raw.exec(sql)),
    run: (sql, params) => enqueue(() => raw.run(sql, params)),
    all: <T>(sql: string, params?: unknown[]) => enqueue(() => raw.all<T>(sql, params)),
    get: <T>(sql: string, params?: unknown[]) => enqueue(() => raw.get<T>(sql, params)),
    exportBytes: () => enqueue(() => raw.exportBytes()),
    transaction: <T>(fn: (tx: Db) => Promise<T>) => enqueue(() => raw.transaction(() => scoped(true, fn))),
    exclusive: <T>(fn: (locked: Db) => Promise<T>) => enqueue(() => scoped(false, fn)),
    async close() {
      // Enqueue even a repeated close, so it cannot race an earlier export or transaction.
      const next = queue.then(async () => { if (!closed) { await raw.close(); closed = true; } });
      queue = next.catch(() => undefined);
      return next;
    },
  };
  return api;
}
