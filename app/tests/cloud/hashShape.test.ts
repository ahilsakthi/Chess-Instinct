import { canonicalJson, snapshotHash } from '../../src/services/accountService';
import { sha256Hex } from '../../src/services/backup';
import type { CloudRow, CloudSnapshot } from '../../src/shared/types';

it('matches canonical bytes across repeated, reordered and mixed row shapes', async () => {
  const rows: CloudRow[] = Array.from({length: 1030}, (_, i) => ({
    z: i, 'a"b': i % 2 ? null : '♞', nested: [false, {z: i, a: true}],
  }));
  rows.push({}, {a: 1, b: 2}, {b: 3, a: 4}, {b: 5, c: 6}, {b: -0, c: undefined},
    {é: 1, 'e\u0301': 2}, {'e\u0301': 3, é: 4}, {'a,b': 1, c: 2}, {a: 1, 'b,c': 2});
  const snapshot: CloudSnapshot = {
    format: 'chess-instinct-state/1', playerId: 'test', schemaVersion: 17,
    savedAt: '', games: [], rating: null, tables: { records: rows },
  };
  const encoded = rows.map(canonicalJson).sort((a,b) => a.localeCompare(b));
  const expected = '{"playerId":"test","tables":{"records":[' + encoded.join(',') + ']}}';
  expect(await snapshotHash(snapshot)).toBe(await sha256Hex(new TextEncoder().encode(expected)));
});
