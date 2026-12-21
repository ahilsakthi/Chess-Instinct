import { expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import type { Db } from '../../src/shared/platform';
import { readSnapshotPayload, writeSnapshotPayload } from '../../src/services/snapshotPayload';

const owner = 'player';
const prefix = '{"text":"';
// The first page boundary falls between the two UTF-16 units of the puzzle symbol.
const payload = JSON.stringify({ text: 'x'.repeat(65535 - prefix.length) + '🧩' + 'नमस्ते🧩"\\'.repeat(30000) });

async function fixture(): Promise<Db> {
  const db = await freshDb();
  await db.run('INSERT INTO cloud_accounts(player_id, google_subject, name, last_seen_at) VALUES(?,?,?,?)',
    [owner, 'player-subject', 'Player', '2026-12-13']);
  return db;
}

it('reads old snapshots and keeps Unicode bridge arguments and results bounded in both directions', async () => {
  const db = await fixture();
  try {
    expect(await readSnapshotPayload(db, owner)).toBeUndefined();
    await db.run('INSERT INTO cloud_snapshots(player_id,payload) VALUES(?,?)', [owner, payload]);
    const sizes: number[] = [];
    const bounded: Db = {
      ...db,
      transaction: <T>(fn: (tx: Db) => Promise<T>) => db.transaction((tx) => fn({
        ...tx,
        run: async (sql, args) => {
          sizes.push(JSON.stringify(args).length);
          return tx.run(sql, args);
        },
        get: async <T>(sql: string, args?: unknown[]) => {
          const row = await tx.get<T>(sql, args);
          sizes.push(JSON.stringify(row).length);
          return row;
        },
      })),
    };
    expect(await readSnapshotPayload(bounded, owner)).toBe(payload);
    await writeSnapshotPayload(bounded, owner, payload + ' ');
    expect(await readSnapshotPayload(bounded, owner)).toBe(payload + ' ');
    expect(Math.max(...sizes)).toBeLessThan(256 * 1024);
    expect(sizes.length).toBeGreaterThan(6);
    expect(await db.all("SELECT name FROM sqlite_temp_master WHERE name='account_snapshot_parts'")).toEqual([]);
  } finally { await db.close(); }
});

it('preserves a prior archive on failed publication, outer rollback or owner-preserving import', async () => {
  const db = await fixture();
  try {
    await writeSnapshotPayload(db, owner, '{}');
    await expect(writeSnapshotPayload(db, owner, payload + '!')).rejects.toThrow();
    expect(await readSnapshotPayload(db, owner)).toBe('{}');
    await expect(db.transaction(async tx => {
      await writeSnapshotPayload(tx, owner, payload);
      expect(await readSnapshotPayload(tx, owner)).toBe(payload);
      throw new Error('abort restore');
    })).rejects.toThrow('abort restore');
    await writeSnapshotPayload(db, owner, payload, true);
    expect(await readSnapshotPayload(db, owner)).toBe('{}');
  } finally { await db.close(); }
});

it('bounds full-document scans and preserves order across multiple scratch levels', { timeout: 60000 }, async () => {
  const db = await fixture();
  try {
    // More than 16 x 16 pages forces a second level. Put a supplementary character
    // exactly at a split and mixed scripts on each side of the final partial page.
    const big = JSON.stringify({ text: 'x'.repeat(65535 - prefix.length) + '🧩अ' + 'a'.repeat(16 * 1024 * 1024) + '最後♟' });
    await db.run('INSERT INTO cloud_snapshots(player_id,payload) VALUES(?,?)', [owner, big]);
    let fullScans = 0, deepest = 0, pages = 0;
    const measured: Db = {
      ...db,
      transaction: <T>(fn: (tx: Db) => Promise<T>) => db.transaction(tx => fn({
        ...tx,
        run: async (sql, args) => {
          if (sql.includes('FROM cloud_snapshots')) fullScans++;
          deepest = Math.max(deepest, Number(args?.[0]));
          return tx.run(sql, args);
        },
        get: async <T>(sql: string, args?: unknown[]) => {
          if (sql.includes('FROM cloud_snapshots')) fullScans++;
          if (sql.includes('substr(')) pages++;
          const row = await tx.get<T>(sql, args);
          expect(JSON.stringify(row).length).toBeLessThan(256 * 1024);
          return row;
        },
      })),
    };
    expect(await readSnapshotPayload(measured, owner) === big).toBe(true);
    expect(fullScans).toBeLessThanOrEqual(17);
    expect(pages).toBeGreaterThan(256);
    expect(deepest).toBe(2);
    expect(await db.all("SELECT name FROM sqlite_temp_master WHERE name='account_read_parts'")).toEqual([]);
  } finally { await db.close(); }
});

it('rolls back interrupted reads and can retry inside an existing transaction', async () => {
  const db = await fixture();
  try {
    const large = JSON.stringify({ text: '漢語🧩'.repeat(360000) });
    await writeSnapshotPayload(db, owner, large);
    const interrupted: Db = {
      ...db,
      transaction: <T>(fn: (tx: Db) => Promise<T>) => db.transaction(tx => fn({
        ...tx,
        get: async <T>(sql: string, args?: unknown[]) => {
          if (sql.includes('FROM temp.account_read_parts')) throw new Error('interrupted page');
          return tx.get<T>(sql, args);
        },
      })),
    };
    await expect(readSnapshotPayload(interrupted, owner)).rejects.toThrow('interrupted page');
    expect(await db.all("SELECT name FROM sqlite_temp_master WHERE name='account_read_parts'")).toEqual([]);
    expect(await db.transaction(tx => readSnapshotPayload(tx, owner)) === large).toBe(true);
  } finally { await db.close(); }
});

it('groups small ASCII pages into bounded calls while preserving the entire snapshot', async () => {
  const db = await fixture();
  const text = JSON.stringify({ data: 'x'.repeat(1024 * 1024) });
  let writes = 0;
  try {
    const measured: Db = { ...db, transaction: <T>(fn: (tx: Db) => Promise<T>) => db.transaction(tx => fn({
      ...tx, run: async (sql, args) => {
        if (sql.startsWith('INSERT INTO temp.account_snapshot_parts')) {
          writes++;
          expect(new TextEncoder().encode(JSON.stringify(args)).length).toBeLessThan(256 * 1024);
        }
        return tx.run(sql, args);
      },
    })) };
    await writeSnapshotPayload(measured, owner, text);
    expect(await readSnapshotPayload(db, owner)).toBe(text);
    expect(writes).toBeLessThanOrEqual(6);
  } finally { await db.close(); }
});
