import { describe, expect, it, vi } from 'vitest';
import type { HttpClient, HttpRequest, HttpResponse } from '../../src/shared/platform';
import {
  LATEST_RELEASE_URL, ANDROID_FLOOR_SDK, androidReleaseName, androidSdkFromUserAgent, apkAssetName, checkForUpdate,
  createAppUpdater, evaluateRelease, parseReleaseTag, parseSha256Sums, releaseFloorSdk,
  plainNotes, NOTES_MAX_LINES,
  shouldBlockForUpdate, versionCodeFromTag, AppUpdateError,
} from '../../src/platform/appUpdate';
import type { AppUpdatePlugin } from '../../src/platform/plugins';

const BASE = 'https://github.com/ahilsakthi/Chess-Instinct/releases/download';
const HASH = 'a'.repeat(64);

function release(tag = 'v1.2.3', over: Record<string, unknown> = {}) {
  return {
    tag_name: tag, draft: false, prerelease: false, body: 'Notes',
    assets: [
      { name: `chessboom-${tag}-arm64-v8a.apk`, size: 123456, browser_download_url: `${BASE}/${tag}/chessboom-${tag}-arm64-v8a.apk` },
      { name: `chessboom-${tag}-x86_64-EMULATOR-ONLY.apk`, size: 99, browser_download_url: `${BASE}/${tag}/x.apk` },
      { name: 'SHA256SUMS.txt', size: 300, browser_download_url: `${BASE}/${tag}/SHA256SUMS.txt` },
    ],
    ...over,
  };
}
const sums = (tag = 'v1.2.3', h = HASH) => `${'b'.repeat(64)}  other.sqlite\n${h}  chessboom-${tag}-arm64-v8a.apk\n`;

function fakeHttp(routes: (req: HttpRequest) => HttpResponse | Error): HttpClient & { calls: HttpRequest[] } {
  const calls: HttpRequest[] = [];
  return { calls, async request(req) { calls.push(req); const r = routes(req); if (r instanceof Error) throw r; return r; } };
}
const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('tag and versionCode (must match release.yml)', () => {
  it('parses strict vMAJOR.MINOR.PATCH', () => {
    expect(parseReleaseTag('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 });
    for (const bad of ['1.2.3', 'v1.2', 'v1.2.3-rc1', 'v1.2.3.4', 'V1.2.3', 'v1.2.x', '', 'v1.1000.0', 'v1.0.1000', 'v2101.0.0', undefined, 5]) {
      expect(parseReleaseTag(bad)).toBeNull();
    }
  });
  it('uses MAJOR*1000000+MINOR*1000+PATCH', () => {
    expect(versionCodeFromTag('v1.0.0')).toBe(1_000_000);
    expect(versionCodeFromTag('v1.2.3')).toBe(1_002_003);
    expect(versionCodeFromTag('v0.0.1')).toBe(1);
    expect(versionCodeFromTag('v2100.999.999')).toBeLessThan(2 ** 31);
    expect(versionCodeFromTag('v1.10.0')).toBeGreaterThan(versionCodeFromTag('v1.9.99')!);
  });
});

describe('parseSha256Sums', () => {
  it('finds the hash by exact name, text or binary marker, lower-casing it', () => {
    expect(parseSha256Sums(sums(), apkAssetName('v1.2.3'))).toBe(HASH);
    expect(parseSha256Sums(`${'C'.repeat(64)} *x.apk\r\n`, 'x.apk')).toBe('c'.repeat(64));
  });
  it('refuses missing, partial-name, short-hash and garbage lines', () => {
    expect(parseSha256Sums(sums(), 'nope.apk')).toBeNull();
    expect(parseSha256Sums(`${HASH}  xgrandmaster.apk\n`, 'grandmaster.apk')).toBeNull();
    expect(parseSha256Sums(`${'a'.repeat(63)}  x.apk\n`, 'x.apk')).toBeNull();
    expect(parseSha256Sums('', 'x.apk')).toBeNull();
    expect(parseSha256Sums('not a sums file', 'x.apk')).toBeNull();
  });
});

describe('evaluateRelease', () => {
  it('offers a newer release with the arm64 asset (not the emulator one)', () => {
    const v = evaluateRelease(release(), 1_000_000);
    expect(v.kind).toBe('newer');
    if (v.kind === 'newer') {
      expect(v.offer).toMatchObject({ versionName: 'v1.2.3', versionCode: 1_002_003, size: 123456, notes: 'Notes' });
      expect(v.offer.apkUrl).toContain('arm64-v8a.apk');
      expect(v.offer.sumsUrl).toContain('SHA256SUMS.txt');
    }
  });
  it('ignores drafts, pre-releases, bad tags and junk', () => {
    expect(evaluateRelease(release('v9.0.0', { draft: true }), 1)).toEqual({ kind: 'ignored', reason: 'draft' });
    expect(evaluateRelease(release('v9.0.0', { prerelease: true }), 1)).toEqual({ kind: 'ignored', reason: 'prerelease' });
    expect(evaluateRelease(release('v9.0'), 1)).toEqual({ kind: 'ignored', reason: 'bad-tag' });
    expect(evaluateRelease(release('v9.0.0-beta'), 1)).toEqual({ kind: 'ignored', reason: 'bad-tag' });
    expect(evaluateRelease(null, 1)).toEqual({ kind: 'ignored', reason: 'bad-json' });
    expect(evaluateRelease('x', 1)).toEqual({ kind: 'ignored', reason: 'bad-json' });
  });
  it('lower or equal version is not newer', () => {
    expect(evaluateRelease(release('v1.2.3'), 1_002_003)).toEqual({ kind: 'not-newer' });
    expect(evaluateRelease(release('v1.2.3'), 1_002_004)).toEqual({ kind: 'not-newer' });
    expect(evaluateRelease(release('v1.2.3'), 5_000_000)).toEqual({ kind: 'not-newer' });
  });
  it('flags missing assets and foreign download URLs', () => {
    const r = release();
    expect(evaluateRelease({ ...r, assets: r.assets.filter((a) => !a.name.endsWith('arm64-v8a.apk')) }, 1)).toEqual({ kind: 'incomplete', reason: 'no-apk' });
    expect(evaluateRelease({ ...r, assets: r.assets.filter((a) => a.name !== 'SHA256SUMS.txt') }, 1)).toEqual({ kind: 'incomplete', reason: 'no-sums' });
    expect(evaluateRelease({ ...r, assets: undefined }, 1)).toEqual({ kind: 'incomplete', reason: 'no-apk' });
    const evil = { ...r, assets: r.assets.map((a) => (a.name.endsWith('arm64-v8a.apk') ? { ...a, browser_download_url: 'https://evil.example/a.apk' } : a)) };
    expect(evaluateRelease(evil, 1)).toEqual({ kind: 'incomplete', reason: 'bad-url' });
    const http = { ...r, assets: r.assets.map((a) => ({ ...a, browser_download_url: a.browser_download_url.replace('https', 'http') })) };
    expect(evaluateRelease(http, 1)).toEqual({ kind: 'incomplete', reason: 'bad-url' });
  });
});

describe('checkForUpdate', () => {
  const installed = { versionCode: 1_000_000 };
  const routes = (rel: unknown, sumsText: string | HttpResponse | Error = sums()) => (req: HttpRequest) => {
    if (req.url === LATEST_RELEASE_URL) return ok(rel);
    if (req.url.endsWith('SHA256SUMS.txt')) return typeof sumsText === 'string' ? ok(sumsText) : sumsText;
    return { status: 404, headers: {}, body: '' };
  };

  it('returns the full offer with the verified hash; sends no auth header', async () => {
    const http = fakeHttp(routes(release()));
    const r = await checkForUpdate(http, installed);
    expect(r).toEqual({
      status: 'available', available: true, versionName: 'v1.2.3', versionCode: 1_002_003, sha256: HASH, size: 123456, notes: 'Notes',
      apkUrl: `${BASE}/v1.2.3/chessboom-v1.2.3-arm64-v8a.apk`,
    });
    expect(http.calls[0]!.url).toBe('https://api.github.com/repos/ahilsakthi/Chess-Instinct/releases/latest');
    for (const c of http.calls) expect(Object.keys(c.headers ?? {}).map((k) => k.toLowerCase())).not.toContain('authorization');
  });
  it('bounds the whole update check even when the native checksum request stalls', async () => {
    vi.useFakeTimers();
    try {
      const http: HttpClient = { request: async (r) => {
        if (r.url === LATEST_RELEASE_URL) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          return ok(release());
        }
        return new Promise<HttpResponse>(() => {});
      } };
      const result = vi.fn();
      void checkForUpdate(http, installed).then(result);
      await vi.advanceTimersByTimeAsync(4000);
      expect(result).toHaveBeenCalledWith(expect.objectContaining({ status: 'unknown', available: false }));
    } finally { vi.useRealTimers(); }
  });
  it('up to date: does not fetch the sums', async () => {
    const http = fakeHttp(routes(release('v1.0.0')));
    expect(await checkForUpdate(http, installed)).toEqual({ status: 'up-to-date', available: false });
    expect(http.calls).toHaveLength(1);
  });
  it('draft / prerelease / malformed tag -> up to date (ignored)', async () => {
    for (const rel of [release('v5.0.0', { draft: true }), release('v5.0.0', { prerelease: true }), release('latest')]) {
      expect((await checkForUpdate(fakeHttp(routes(rel)), installed)).status).toBe('up-to-date');
    }
  });
  it('maps failures to unknown without throwing', async () => {
    const reason = async (h: HttpClient) => { const r = await checkForUpdate(h, installed); expect(r.available).toBe(false); return r.status === 'unknown' ? r.reason : r.status; };
    expect(await reason(fakeHttp(() => new Error('offline')))).toBe('offline');
    expect(await reason(fakeHttp(() => ({ status: 403, headers: {}, body: '{"message":"rate limit"}' })))).toBe('rate-limited');
    expect(await reason(fakeHttp(() => ({ status: 429, headers: {}, body: '' })))).toBe('rate-limited');
    expect(await reason(fakeHttp(() => ({ status: 404, headers: {}, body: '' })))).toBe('no-release');
    expect(await reason(fakeHttp(() => ({ status: 500, headers: {}, body: '' })))).toBe('http-error');
    expect(await reason(fakeHttp(() => ok('<html>')))).toBe('bad-response');
    expect(await reason(fakeHttp(() => ok('null')))).toBe('bad-response');
  });
  it('refuses the update when the hash cannot be obtained', async () => {
    const reason = async (s: string | HttpResponse | Error) => { const r = await checkForUpdate(fakeHttp(routes(release(), s)), installed); return r.status === 'unknown' ? r.reason : r.status; };
    expect(await reason('')).toBe('no-hash');
    expect(await reason(sums('v1.2.3').replace('arm64-v8a', 'x86_64'))).toBe('no-hash');
    expect(await reason({ status: 404, headers: {}, body: '' })).toBe('no-hash');
    expect(await reason(new Error('boom'))).toBe('offline');
  });
  it('missing arm64 asset -> unknown incomplete-release', async () => {
    const rel = release();
    const r = await checkForUpdate(fakeHttp(routes({ ...rel, assets: [] })), installed);
    expect(r).toEqual({ status: 'unknown', available: false, reason: 'incomplete-release' });
  });
});

describe('Android floor: a phone too old is never offered a blocking update', () => {
  const installedAt = { versionCode: 1_000_000 };
  const routeFor = (rel: unknown) => (req: HttpRequest) => req.url === LATEST_RELEASE_URL ? ok(rel) : ok(sums());
  const releaseWithFloor = (floor?: number) => release('v1.2.3', { body: floor === undefined ? 'Notes' : `Notes\n\nandroid-floor: ${floor}` });

  it('reads the phone API level from the WebView user agent, and says so in plain words', () => {
    expect(androidSdkFromUserAgent('Mozilla/5.0 (Linux; Android 12; Pixel 5 Build/SP1A.210812; wv) AppleWebKit/537.36')).toBe(31);
    expect(androidSdkFromUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36')).toBe(34);
    expect(androidSdkFromUserAgent('Mozilla/5.0 (Linux; Android 9; SM-G960F) AppleWebKit/537.36')).toBeNull();
    expect(androidSdkFromUserAgent('Mozilla/5.0 (X11; Linux x86_64)')).toBeNull();
    expect(androidSdkFromUserAgent(undefined)).toBeNull();
    expect(androidReleaseName(34)).toBe('Android 14');
    expect(androidReleaseName(31)).toBe('Android 12');
    expect(androidReleaseName(null)).toBe('an unknown Android version');
  });

  it('a release that declares no floor is treated as this build floor', () => {
    expect(releaseFloorSdk('Notes')).toBe(ANDROID_FLOOR_SDK);
    expect(releaseFloorSdk('some words\nandroid-floor: 36')).toBe(36);
    expect(releaseFloorSdk(undefined)).toBe(ANDROID_FLOOR_SDK);
    expect(evaluateRelease(releaseWithFloor(), 1_000_000)).toMatchObject({ kind: 'newer', offer: { floorSdk: ANDROID_FLOOR_SDK } });
  });

  it('a phone below the floor gets no update and no gate', async () => {
    const http = fakeHttp(routeFor(releaseWithFloor(34)));
    const r = await checkForUpdate(http, installedAt, { sdk: 31 });
    expect(r).toEqual({ status: 'needs-newer-android', available: false, requiredSdk: 34, deviceSdk: 31 });
    expect(http.calls).toHaveLength(1); // it never even fetches the checksum
    expect(shouldBlockForUpdate({ available: r.available, online: true, gameActive: false, botLockActive: false, androidTooOld: r.status === 'needs-newer-android' })).toBe('NONE');
  });

  it('a phone at the floor is offered the update, and the gate still blocks', async () => {
    const r = await checkForUpdate(fakeHttp(routeFor(releaseWithFloor(34))), installedAt, { sdk: 34 });
    expect(r.status).toBe('available');
    expect(shouldBlockForUpdate({ available: true, online: true, gameActive: false, botLockActive: false, androidTooOld: false })).toBe('BLOCK');
  });

  it('a release that raises the floor above the running build is hidden from that build too', async () => {
    expect((await checkForUpdate(fakeHttp(routeFor(releaseWithFloor(36))), installedAt, { sdk: 34 })).status).toBe('needs-newer-android');
  });

  it('an unreadable device version never blocks: the app carries on', async () => {
    const r = await checkForUpdate(fakeHttp(routeFor(releaseWithFloor(34))), installedAt, { sdk: null });
    expect(r.status).toBe('available');
  });
});

describe('shouldBlockForUpdate (exhaustive)', () => {
  const bools = [false, true];
  for (const available of bools) for (const online of bools) for (const gameActive of bools) for (const botLockActive of bools) for (const androidTooOld of bools) {
    const expected = !available || androidTooOld ? 'NONE' : online && !gameActive && !botLockActive ? 'BLOCK' : 'ASK_LATER';
    it(`available=${available} online=${online} game=${gameActive} botLock=${botLockActive} androidTooOld=${androidTooOld} -> ${expected}`, () => {
      expect(shouldBlockForUpdate({ available, online, gameActive, botLockActive, androidTooOld })).toBe(expected);
    });
  }
});

describe('createAppUpdater (native wrapper)', () => {
  function fakePlugin(over: Partial<AppUpdatePlugin> = {}) {
    const listeners = new Map<string, (e: never) => void>();
    const removed: string[] = [];
    const plugin = {
      getInstalledVersion: vi.fn(async () => ({ versionCode: 1_000_000, versionName: '1.0.0' })),
      canInstall: vi.fn(async () => ({ allowed: true })),
      openInstallSettings: vi.fn(async () => undefined),
      download: vi.fn(async () => ({ size: 1, sha256: HASH, host: 'objects.githubusercontent.com' })),
      install: vi.fn(async () => ({ started: true, sessionId: 7 })),
      cancelDownload: vi.fn(async () => undefined),
      addListener: vi.fn(async (ev: string, fn: (e: never) => void) => { listeners.set(ev, fn); return { remove: async () => { removed.push(ev); } }; }),
      ...over,
    } as unknown as AppUpdatePlugin;
    return { plugin, listeners, removed };
  }
  const offer = { apkUrl: `${BASE}/v1.2.3/a.apk`, sha256: HASH, size: 10 };

  it('passes url/sha/size, relays progress, removes the listener', async () => {
    const { plugin, listeners, removed } = fakePlugin();
    const seen: number[] = [];
    const p = createAppUpdater(plugin, () => true).download(offer, (e) => seen.push(e.received));
    await p;
    listeners.get('downloadProgress')!({ received: 5, total: 10 } as never);
    expect(plugin.download).toHaveBeenCalledWith({ url: offer.apkUrl, sha256: HASH, expectedSize: 10 });
    expect(removed).toEqual(['downloadProgress']);
    expect(seen).toEqual([5]);
  });
  it('omits expectedSize when unknown', async () => {
    const { plugin } = fakePlugin();
    await createAppUpdater(plugin).download({ apkUrl: offer.apkUrl, sha256: HASH });
    expect(plugin.download).toHaveBeenCalledWith({ url: offer.apkUrl, sha256: HASH });
  });
  it('wraps native errors with their code and still cleans up', async () => {
    const { plugin, removed } = fakePlugin({ download: vi.fn(async () => { throw Object.assign(new Error('bad'), { code: 'HASH_MISMATCH' }); }) });
    const err = await createAppUpdater(plugin).download(offer, () => undefined).catch((e) => e);
    expect(err).toBeInstanceOf(AppUpdateError);
    expect(err.code).toBe('HASH_MISMATCH');
    expect(removed).toEqual(['downloadProgress']);
  });
  it('install subscribes before starting, returns unsubscribe, and unsubscribes on failure', async () => {
    const a = fakePlugin();
    const stop = await createAppUpdater(a.plugin).install(() => undefined);
    expect(a.listeners.has('installResult')).toBe(true);
    stop();
    expect(a.removed).toEqual(['installResult']);
    const b = fakePlugin({ install: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'INSTALL_NOT_ALLOWED' }); }) });
    await expect(createAppUpdater(b.plugin).install(() => undefined)).rejects.toMatchObject({ code: 'INSTALL_NOT_ALLOWED' });
    expect(b.removed).toEqual(['installResult']);
  });
  it('simple passthroughs', async () => {
    const { plugin } = fakePlugin();
    const u = createAppUpdater(plugin, () => false);
    expect(u.available()).toBe(false);
    expect(await u.canInstall()).toBe(true);
    expect((await u.installedVersion()).versionCode).toBe(1_000_000);
    await u.openInstallSettings(); await u.cancelDownload();
    expect(plugin.cancelDownload).toHaveBeenCalled();
  });
});

describe('plainNotes: the update screen shows the bullets and nothing else', () => {
  // Exactly what v1.0.16 published: the old release body, which the sponsor saw in the dialog.
  const oldBody = [
    'Install the **arm64-v8a** APK on your phone (see docs/SIDELOAD.md), then run docs/SMOKE_TEST.md.',
    'Source code (GPLv3, includes Stockfish): https://github.com/ahilsakthi/Chess-Instinct/tree/v1.0.16',
    'SHA-256 checksums are in SHA256SUMS.txt.',
    'android-floor: 34',
  ].join('\n');

  it('a body with no bullets shows no list at all (the old boilerplate)', () => {
    expect(plainNotes(oldBody)).toEqual([]);
  });

  it('shows only the bullets, in order, and drops the floor line and the prose around it', () => {
    const body = [
      '## What is new',
      '',
      '- Review names the move that cost the game.',
      'Install the arm64-v8a APK (see docs/SIDELOAD.md).',
      '- Train cards say what is due.',
      '',
      'android-floor: 34',
    ].join('\n');
    expect(plainNotes(body)).toEqual(['Review names the move that cost the game.', 'Train cards say what is due.']);
  });

  it('drops a bullet it cannot show in plain words instead of mangling it', () => {
    expect(plainNotes('- Fixed **x86_64** builds; see https://example.com/x')).toEqual([]);
    expect(plainNotes('- Checksums are in SHA256SUMS.txt')).toEqual([]);
    expect(plainNotes('- Read docs/SMOKE_TEST.md first')).toEqual([]);
    expect(plainNotes('- Install the arm64-v8a APK')).toEqual(['Install the app file']);
    expect(plainNotes('- ## Still fine')).toEqual(['Still fine']);
  });

  it(`stops at ${NOTES_MAX_LINES} lines and keeps each one short`, () => {
    const body = Array.from({ length: 12 }, (_, i) => `- change ${i + 1}`).join('\n');
    const notes = plainNotes(body);
    expect(notes).toHaveLength(NOTES_MAX_LINES);
    expect(notes[0]).toBe('change 1');
    const long = plainNotes(`- ${'x'.repeat(400)}`);
    expect(long[0]!.length).toBeLessThanOrEqual(200);
  });

  it('accepts *, + and - bullets, ignores anything that is not text, and never throws', () => {
    expect(plainNotes('* one\n+ two\n- three')).toEqual(['one', 'two', 'three']);
    expect(plainNotes('')).toEqual([]);
    expect(plainNotes(undefined)).toEqual([]);
    expect(plainNotes(null)).toEqual([]);
    expect(plainNotes(42)).toEqual([]);
    expect(plainNotes('- android-floor: 36\n- real change')).toEqual(['real change']);
  });
});

it.each([200,404,503])('rechecks the required tag when latest needs newer Android (%i)', async (status) => {
  const http = fakeHttp(req => {
    if (req.url === LATEST_RELEASE_URL) return ok(release('v1.2.4', { body: 'android-floor: 36' }));
    if (req.url.endsWith('/releases/tags/v1.2.3')) return { ...ok(release('v1.2.3')), status };
    return ok(sums());
  });
  const result = await checkForUpdate(http, { versionCode: 1000000 }, { sdk: 34 }, 1002003);
  expect(result.status).toBe(status === 200 ? 'available' : status === 404 ? 'needs-newer-android' : 'unknown');
});

it.each(['draft', 'prerelease', 'mismatch'])('handles a %s response for an earlier mandatory tag', async (kind) => {
  const http = fakeHttp(req => req.url === LATEST_RELEASE_URL
    ? ok(release('v1.2.4', { body: 'android-floor: 36' }))
    : ok(release(kind === 'mismatch' ? 'v1.2.2' : 'v1.2.3', { [kind]: true })));
  const result = await checkForUpdate(http, { versionCode: 1000000 }, { sdk: 34 }, 1002003);
  expect(result.status).toBe(kind === 'mismatch' ? 'unknown' : 'needs-newer-android');
});
