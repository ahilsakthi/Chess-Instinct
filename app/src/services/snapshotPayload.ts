import type { Db } from '../shared/platform';

// Keep even heavily escaped JSON well below a single Android cursor window / bridge message.
const PAGE = 64 * 1024;
// Direct reads won for small payloads. Bound long scans to at most 16 slices
// per level, reusing one scratch row at each depth instead of copying the archive.
const FANOUT = 16;

/** Read the original TEXT format, including snapshots written before paging was introduced. */
export async function readSnapshotPayload(db: Db, playerId: string): Promise<string | undefined> {
  return db.transaction(async (tx) => {
    const size = await tx.get<{ chars: number }>('SELECT length(payload) AS chars FROM cloud_snapshots WHERE player_id=?', [playerId]);
    if (!size) return undefined;
    const parts: string[] = [];
    // SQLite scans TEXT from the beginning for each substr. Split long ranges
    // inside SQLite first so successive pages don't repeatedly scan the entire
    // document. Both length and substr count code points, including emoji.
    const read = async (depth: number, chars: number): Promise<void> => {
      const source = depth === 0
        ? 'SELECT substr(payload, ?, ?) AS part FROM cloud_snapshots WHERE player_id=?'
        : 'SELECT substr(part, ?, ?) AS part FROM temp.account_read_parts WHERE level=?';
      const key = depth === 0 ? playerId : depth;
      const pages = Math.ceil(chars / PAGE);
      if (pages <= FANOUT) {
        for (let offset = 0; offset < chars; offset += PAGE) {
          const row = await tx.get<{ part: string }>(source, [offset + 1, PAGE, key]);
          if (!row?.part) throw new Error('The saved account changed during loading.');
          parts.push(row.part);
        }
        return;
      }
      // Balance the number of parent and leaf scans when just two levels suffice.
      const children = Math.min(FANOUT, Math.ceil(Math.sqrt(pages)));
      const stride = Math.ceil(pages / children) * PAGE;
      for (let offset = 0; offset < chars; offset += stride) {
        await tx.run(`INSERT INTO temp.account_read_parts(level,part) VALUES(?,(${source})) ON CONFLICT(level) DO UPDATE SET part=excluded.part`,
          [depth + 1, offset + 1, stride, key]);
        await read(depth + 1, Math.min(stride, chars - offset));
      }
    };
    const staged = size.chars > PAGE * FANOUT;
    if (staged) await tx.exec('CREATE TEMP TABLE account_read_parts (level INTEGER PRIMARY KEY, part TEXT NOT NULL)');
    await read(0, size.chars);
    if (staged) await tx.exec('DROP TABLE temp.account_read_parts');
    return parts.join('');
  });
}

/** The existing json_valid constraint must see a complete document, never a partial append. */
export async function writeSnapshotPayload(db: Db, playerId: string, payload: string, keepExisting = false): Promise<void> {
  const insert = 'INSERT INTO cloud_snapshots(player_id,payload) VALUES';
  const conflict = keepExisting ? 'ON CONFLICT(player_id) DO NOTHING' : 'ON CONFLICT(player_id) DO UPDATE SET payload=excluded.payload';
  if (payload.length <= PAGE) {
    await db.run(`${insert}(?,?) ${conflict}`, [playerId, payload]);
    return;
  }
  // One connection lease protects all pages. Nested calls join the account restore transaction.
  // A rollback also undoes creation of the temporary table, leaving the prior snapshot intact.
  await db.transaction(async (tx) => {
    await tx.exec('CREATE TEMP TABLE account_snapshot_parts (seq INTEGER PRIMARY KEY, part TEXT NOT NULL)');
    // Keep the serialized arguments under 256 KiB, including escaping and UTF-8.
    // Leave space for the bridge envelope, offsets and separators.
    const encoder = new TextEncoder();
    const args: (string | number)[] = [];
    let bytes = 0;
    const flush = async () => {
      if (!args.length) return;
      const rows = Array(args.length / 2).fill('(?,?)').join(',');
      await tx.run('INSERT INTO temp.account_snapshot_parts(seq,part) VALUES' + rows, args.splice(0));
      bytes = 0;
    };
    for (let start = 0; start < payload.length;) {
      let end = Math.min(start + PAGE, payload.length);
      const tail = payload.charCodeAt(end - 1);
      if (end < payload.length && tail >= 0xd800 && tail <= 0xdbff) end--;
      const part = payload.slice(start, end);
      const size = encoder.encode(JSON.stringify(part)).length;
      if (bytes + size > 240 * 1024) await flush();
      args.push(start, part);
      bytes += size;
      start = end;
    }
    await flush();
    await tx.run(`${insert}(?,(SELECT group_concat(part,'') FROM
      (SELECT part FROM temp.account_snapshot_parts ORDER BY seq))) ${conflict}`, [playerId]);
    await tx.exec('DROP TABLE temp.account_snapshot_parts');
  });
}
