import { expect, it } from 'vitest';
import { SCHEMA_VERSION } from '../../src/data/migrate';
import { snapshotHash } from '../../src/services/accountService';
import { encodeLight, decodeLight } from '../../src/services/lightRestore';
import type { CloudSnapshot } from '../../src/shared/types';

const checksum = 'a'.repeat(64);
const games = Array.from({ length: 5 }, (_, id) => ({ id }));
const full: CloudSnapshot = {
  format: 'chess-instinct-state/1', playerId: 'test', schemaVersion: SCHEMA_VERSION,
  savedAt: '2026-01-01', rating: 900, games,
  tables: { games, puzzles: [{ puzzle_id: 'later', fen: 'f', moves_uci: '[]', themes: '[]',
    opening_tags: '[]', rating: 1200, rating_deviation: 50, popularity: 90, nb_plays: 10, setup_plies: 1 }] },
};

it('retains the complete baseline and games and skips redundant companion uploads', async () => {
  const body = await encodeLight(full, checksum);
  const { snapshot, baseHash } = decodeLight(body!, 'test', checksum);
  expect(snapshot.games).toEqual(games);
  expect(snapshot.tables.puzzles).toEqual([]);
  expect(baseHash).toBe(await snapshotHash(full));
  expect(await encodeLight(snapshot, checksum)).toBeUndefined();
});

it('rejects stale, mismatched and malformed companions', async () => {
  const body = (await encodeLight(full, checksum))!;
  expect(() => decodeLight(body, 'other', checksum)).toThrow();
  expect(() => decodeLight(body, 'test', 'b'.repeat(64))).toThrow();
  const data = JSON.parse(body);
  for (const patch of [{ baseHash: 'bad' }, { snapshot: { ...data.snapshot, schemaVersion: 0 } },
    { snapshot: { ...data.snapshot, games: [] } }, { snapshot: { ...data.snapshot, tables: null } }]) {
    expect(() => decodeLight(JSON.stringify({ ...data, ...patch }), 'test', checksum)).toThrow();
  }
});
