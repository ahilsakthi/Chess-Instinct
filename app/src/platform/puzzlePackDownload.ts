import { Capacitor, registerPlugin } from '@capacitor/core';
import { OPTIONAL_PACK_SHARD_MAX_BYTES, type OptionalPuzzlePackReader } from '../data/optionalPuzzlePacks';
import { base64ToBytes } from './base64';

export interface PuzzlePackDownloadBridge {
  readAsset(request: { url: string; maxBytes: number }): Promise<unknown>;
}

const pluginName = 'PuzzlePackDownload';
const nativeBridge = registerPlugin<PuzzlePackDownloadBridge>(pluginName);

/** Native-only reader. The Android bridge enforces the initial URL, each redirect and the byte limit. */
export function createPuzzlePackReader(bridge: PuzzlePackDownloadBridge | null =
  Capacitor.isNativePlatform() && Capacitor.isPluginAvailable(pluginName) ? nativeBridge : null): OptionalPuzzlePackReader | null {
  if (!bridge) return null;
  return {
    async readAsset(url, maxBytes) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > OPTIONAL_PACK_SHARD_MAX_BYTES) {
        throw new Error('Invalid puzzle pack download size limit.');
      }
      const result = await bridge.readAsset({ url, maxBytes });
      if (!result || typeof result !== 'object' || !('found' in result)) throw new Error('Invalid puzzle pack download response.');
      if (result.found === false) return null;
      if (result.found !== true || !('data' in result) || typeof result.data !== 'string' || !result.data ||
          !('finalUrl' in result) || typeof result.finalUrl !== 'string' || !result.finalUrl) {
        throw new Error('Invalid puzzle pack download response.');
      }
      const { data, finalUrl } = result;
      const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
      if (data.length > 4 * Math.ceil(maxBytes / 3) || (data.length / 4) * 3 - padding > maxBytes) {
        throw new Error('The puzzle pack response exceeded its size limit.');
      }
      if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error('Invalid puzzle pack download data.');
      return { bytes: base64ToBytes(data), finalUrl };
    },
  };
}
