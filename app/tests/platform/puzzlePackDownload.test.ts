import { expect, it, vi } from 'vitest';
import { createPuzzlePackReader } from '../../src/platform/puzzlePackDownload';

const url = 'https://github.com/ahilsakthi/Chess-Instinct/releases/download/puzzle-packs/puzzle-packs.catalog.json';
const finalUrl = 'https://release-assets.githubusercontent.com/github-production-release-asset/fixture';

it('adapts the supported native plugin and sends the exact per-asset byte cap', async () => {
  const readAsset = vi.fn(async () => ({ found: true, finalUrl, data: 'ABP/' }));
  const reader = createPuzzlePackReader({ readAsset })!;
  expect(await reader.readAsset(url, 3)).toEqual({ finalUrl, bytes: new Uint8Array([0, 19, 255]) });
  expect(readAsset).toHaveBeenCalledWith({ url, maxBytes: 3 });
});

it('has no web fallback and returns null only for the native not-found result', async () => {
  expect(createPuzzlePackReader(null)).toBeNull();
  const reader = createPuzzlePackReader({ readAsset: async () => ({ found: false }) })!;
  await expect(reader.readAsset(url, 8)).resolves.toBeNull();
  const failure = createPuzzlePackReader({ readAsset: async () => { throw new Error('Download failed'); } })!;
  await expect(failure.readAsset(url, 8)).rejects.toThrow('Download failed');
});

it('rejects limits or malformed and oversized base64 across the bridge', async () => {
  for (const result of [{}, { found: true, data: 'AA==' }, { found: true, data: 'AAAA', finalUrl },
    { found: true, data: 'not base64', finalUrl }, { found: true, data: '', finalUrl }]) {
    const reader = createPuzzlePackReader({ readAsset: async () => result })!;
    await expect(reader.readAsset(url, 2)).rejects.toThrow(/invalid|limit/i);
  }
  const readAsset = vi.fn();
  const reader = createPuzzlePackReader({ readAsset })!;
  for (const limit of [0, 1.5, Infinity, 2 * 1024 * 1024 + 1]) await expect(reader.readAsset(url, limit)).rejects.toThrow(/limit/i);
  expect(readAsset).not.toHaveBeenCalled();
});
