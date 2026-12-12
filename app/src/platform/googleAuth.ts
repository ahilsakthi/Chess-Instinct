import type { HttpResponse } from '../shared/platform';
import type { GoogleAccount, GoogleAuth, GoogleAuthorizedRequest } from '../shared/types';
import { GoogleAuthNative, hasNativePlugin, type GoogleAuthNativePlugin } from './plugins';

export function allowedGoogleRequest(request: GoogleAuthorizedRequest): boolean {
  try {
    if (!['GET', 'POST', 'PATCH', 'PUT'].includes(request.method) || request.url !== request.url.trim() || /(?:^|\/)\.{1,2}(?:\/|$)|%2f|%5c|%2e|\\/i.test(request.url.split('?')[0]!)) return false;
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || url.hash) return false;
    const allowed = url.hostname === 'www.googleapis.com' && /^\/(?:upload\/)?drive\/v3\/files(?:\/[A-Za-z0-9_-]+)?$/.test(url.pathname)
      || url.hostname === 'sheets.googleapis.com' && /^\/v4\/spreadsheets\/[A-Za-z0-9_-]+(?::batchUpdate)?$/.test(url.pathname);
    return allowed && Object.entries(request.headers ?? {}).every(([key, value]) => ['accept', 'content-type', 'if-match'].includes(key.toLowerCase()) && !/[\r\n]/.test(value));
  } catch { return false; }
}

function accountFrom(value: unknown): GoogleAccount {
  const account = value as Partial<GoogleAccount> | null;
  if (!account || typeof account.subject !== 'string' || !account.subject || account.subject.length > 512 || typeof account.name !== 'string') throw new Error('Google did not return a valid account');
  let photoUrl: string | undefined;
  if (typeof account.photoUrl === 'string') {
    try { const photo = new URL(account.photoUrl); if (photo.protocol === 'https:' && /^lh\d+\.googleusercontent\.com$/.test(photo.hostname) && !photo.username && !photo.password) photoUrl = photo.href; } catch { /* a missing picture never blocks sign-in */ }
  }
  // Explicitly pick profile fields: native token fields must never escape through this adapter.
  return { subject: account.subject, name: account.name, ...(typeof account.email === 'string' ? { email: account.email } : {}), ...(photoUrl ? { photoUrl } : {}) };
}

export function createGoogleAuth(plugin: GoogleAuthNativePlugin | null = hasNativePlugin('GoogleAuth') ? GoogleAuthNative : null): GoogleAuth {
  const available = (): GoogleAuthNativePlugin => { if (!plugin) throw new Error('Google sign-in is not available in this build'); return plugin; };
  return {
    async consumeCrash() {
      const crash = (await plugin?.consumeCrash?.())?.crash;
      if (!crash || typeof crash.id !== 'string' || !Number.isFinite(Date.parse(crash.time)) || typeof crash.build !== 'string' || !/^Native process stopped \((memory|permission|io|runtime|other)\)$/.test(crash.message)) return null;
      return { id: crash.id.slice(0, 80), time: crash.time, build: crash.build.slice(0, 40), screen: 'Android', action: 'previous-process-crash', message: crash.message };
    },
    async signIn() { return accountFrom(await available().signIn()); },
    async restore() { if (!plugin) return null; const result = await plugin.restore(); return result.account ? accountFrom(result.account) : null; },
    async signOut() { await plugin?.signOut(); },
    async request(request): Promise<HttpResponse> {
      if (!allowedGoogleRequest(request)) throw new Error('This Google request is not allowed');
      const response = await available().request(request);
      if (!Number.isInteger(response.status) || typeof response.body !== 'string' || !response.headers || typeof response.headers !== 'object') throw new Error('Google returned an unreadable response');
      return { status: response.status, body: response.body, headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key.toLowerCase(), String(value)])) };
    },
  };
}
