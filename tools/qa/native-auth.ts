import { registerPlugin } from '@capacitor/core';
import { hasNativePlugin } from '../../app/src/platform/plugins';
import type { GoogleAuth } from '../../app/src/shared/types';

const marker = registerPlugin<{ status(): Promise<{ enabled: boolean }> }>('ChessBoyQaFixture');
const markerEnabled = async () => hasNativePlugin('ChessBoyQaFixture') && (await marker.status()).enabled === true;

/** Included only by the QA Vite config. An ordinary debug or release APK cannot activate it. */
export async function nativeGoogleAuth(isEnabled = markerEnabled): Promise<GoogleAuth> {
  if (!await isEnabled().catch(() => false)) throw new Error('Android QA requires the opted-in debug APK.');
  const player = { subject: 'chess-boy-android-qa', name: 'QA player' };
  let identity: typeof player | null = player;
  return {
    async restore() { return identity; },
    async signIn() { identity = player; return player; },
    async signOut() { identity = null; },
    async request() { return { status: 503, headers: {}, body: '' }; },
  };
}
