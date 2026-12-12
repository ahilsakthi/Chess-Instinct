import { beforeEach, expect, it, vi } from 'vitest';
const native = vi.hoisted(() => ({ listStaged: vi.fn(), readStaged: vi.fn(), deleteStaged: vi.fn(), quarantineStaged: vi.fn() }));
vi.mock('../../src/platform/plugins', () => ({ LichessSync: native, hasNativePlugin: () => true }));
import { drainStagedGames } from '../../src/platform/syncStaging';
import { PermanentGameImportError } from '../../src/lichess/common';

beforeEach(() => {
  vi.clearAllMocks();
  native.listStaged.mockResolvedValue({ files: [{ name: 'games-1234567890123.ndjson' }] });
  native.readStaged.mockResolvedValue({ ndjson: 'good1\nbad\ngood2\n', done: true, nextOffset: 17 });
  native.quarantineStaged.mockResolvedValue(undefined);
  native.deleteStaged.mockResolvedValue(undefined);
});
it('keeps both valid games and a recoverable private copy of permanent invalid input', async () => {
  const games: string[] = [];
  const result = await drainStagedGames(async (line) => { if (line === 'bad') throw new PermanentGameImportError('invalid game'); games.push(line); });
  expect(games).toEqual(['good1', 'good2']);
  expect(result).toMatchObject({ games: 2, keptFiles: 0, quarantinedFiles: 1 });
  expect(native.quarantineStaged).toHaveBeenCalledWith({ name: 'games-1234567890123.ndjson' });
  expect(native.deleteStaged).toHaveBeenCalledOnce();
});
it('retains the original file on a transient database failure', async () => {
  const result = await drainStagedGames(async () => { throw new Error('database locked'); });
  expect(result.keptFiles).toBe(1);
  expect(native.deleteStaged).not.toHaveBeenCalled();
  expect(native.quarantineStaged).not.toHaveBeenCalled();
});
it('retains the source if quarantine storage fails', async () => {
  native.quarantineStaged.mockRejectedValue(new Error('storage full'));
  const result = await drainStagedGames(async () => { throw new PermanentGameImportError('invalid game'); });
  expect(result.keptFiles).toBe(1);
  expect(native.deleteStaged).not.toHaveBeenCalled();
});
