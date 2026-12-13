// In-app update (BRD D-26). Reads the project's OWN GitHub Releases (no token, no account) and drives the native
// UpdatePlugin.kt (download -> SHA-256 check -> Android PackageInstaller). Only app/src/platform may import Capacitor;
// the UI uses the functions below and the pure policy `shouldBlockForUpdate`.
import type { HttpClient } from '../shared/platform';
import {
  AppUpdate, hasNativePlugin,
  type AppUpdateInstallResult, type AppUpdateInstalledVersion, type AppUpdatePlugin, type AppUpdateProgress,
} from './plugins';

export type { AppUpdateInstallResult, AppUpdateInstalledVersion, AppUpdateProgress };

/** Fixed endpoints: the only two places the updater talks to besides the release CDN that GitHub redirects to. */
export const LATEST_RELEASE_URL = 'https://api.github.com/repos/ahilsakthi/Chess-Instinct/releases/latest';
const RELEASE_DOWNLOAD_PREFIX = 'https://github.com/ahilsakthi/Chess-Instinct/releases/download/';
const RELEASE_DOWNLOAD_PREFIX_LC = RELEASE_DOWNLOAD_PREFIX.toLowerCase();
export const SUMS_ASSET_NAME = 'SHA256SUMS.txt';
export const ARM64_ABI = 'arm64-v8a';

// ---- Android floor (minSdk) ---------------------------------------------------------------------------------
// A release built with a higher minSdk cannot be installed on an older phone: Android refuses the install with
// INSTALL_FAILED_OLDER_SDK. Offering it anyway would put a blocking "Update now" screen in front of a phone that can
// never get past it, and the phone would be stuck. So the floor is read before anything is offered.
// ANDROID_FLOOR_SDK MUST equal minSdkVersion in android/variables.gradle; release.yml fails if the two disagree.
export const ANDROID_FLOOR_SDK = 34;

const ANDROID_NAME_BY_SDK: Record<number, string> = {
  29: 'Android 10', 30: 'Android 11', 31: 'Android 12', 32: 'Android 12L', 33: 'Android 13',
  34: 'Android 14', 35: 'Android 15', 36: 'Android 16',
};
const SDK_BY_ANDROID_RELEASE: Record<string, number> = { '10': 29, '11': 30, '12': 31, '13': 33, '14': 34, '15': 35, '16': 36 };

/** "Android 14" for 34. A level we do not know is worded as the number rather than guessed. */
export function androidReleaseName(sdk: number | null): string {
  if (sdk === null) return 'an unknown Android version';
  return ANDROID_NAME_BY_SDK[sdk] ?? `Android API ${sdk}`;
}

/** The phone's API level from the WebView user agent ("Linux; Android 14; ..."), or null when it cannot be read. */
export function androidSdkFromUserAgent(ua: string | null | undefined): number | null {
  if (typeof ua !== 'string') return null;
  const m = /Android (\d{1,2})(?:[.; )]|$)/.exec(ua);
  if (!m) return null;
  return SDK_BY_ANDROID_RELEASE[m[1]!] ?? null;
}

/** The floor a release declares in its notes ("android-floor: 34"), else this build's own floor (minSdk never drops). */
export function releaseFloorSdk(body: unknown): number {
  if (typeof body === 'string') {
    const m = /android[ -]floor:\s*(\d{1,2})/i.exec(body);
    if (m) { const n = Number(m[1]); if (n >= 21 && n <= 99) return n; }
  }
  return ANDROID_FLOOR_SDK;
}

// ---- what's new (the bullet list the update screen shows) ---------------------------------------------------
// The release body is CHANGELOG.md's section for the tag (release.yml publishes it), so the notes are already a plain
// bullet list. These functions are what keeps the screen to that list: six lines at most, no headings, no URLs, no
// build jargon. Anything else in a body is dropped here, not on the screen.

/** The update screen is a short list, never a wall of text: six lines is the most it shows. */
export const NOTES_MAX_LINES = 6;
const NOTE_MAX_CHARS = 200;

/** Build jargon the screen must never show, even inside a bullet. */
const JARGON = /arm64-v8a|x86_64|https?:\/\/|\bdocs\/|SHA-?256|\bAPKs?\b/i;

/** One bullet with markdown and the one phrase worth translating taken out. Underscores stay: they are part of `x86_64`. */
function plainNote(raw: string): string {
  return raw
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // [text](url) -> text
    .replace(/\b(arm64-v8a|x86_64)\s+APKs?\b/gi, 'app file')
    .replace(/\bAPKs?\b/gi, 'app file')
    .replace(/[#*`>]/g, '')
    .replace(/\s+([.,;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The release body as the update screen shows it: only its bullets, at most six. A heading, a paragraph, a sideload
 * instruction, a source link, a checksum file name or the `android-floor:` line the updater reads is not a bullet, so
 * it never reaches the screen. A body with no bullets yields no list at all.
 */
export function plainNotes(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (!bullet) continue;
    const text = plainNote(bullet[1]!);
    // A bullet that still carries a link, a doc path or an ABI name cannot be shown in plain words, so it is dropped
    // rather than mangled into something that reads like a mistake.
    if (!text || /^android[ -]floor:/i.test(text) || JARGON.test(text)) continue;
    out.push(text.length > NOTE_MAX_CHARS ? `${text.slice(0, NOTE_MAX_CHARS - 1).trimEnd()}…` : text);
    if (out.length === NOTES_MAX_LINES) break;
  }
  return out;
}

// ---- version maths (MUST match .github/workflows/release.yml "Derive version" step) -------------------------

export interface ParsedTag { major: number; minor: number; patch: number }

/** `v1.2.3` only. No pre-release suffixes, no missing parts, minor/patch < 1000, major <= 2100 (int32 versionCode). */
export function parseReleaseTag(tag: unknown): ParsedTag | null {
  if (typeof tag !== 'string') return null;
  const m = /^v(\d{1,4})\.(\d{1,3})\.(\d{1,3})$/.exec(tag);
  if (!m) return null;
  const major = Number(m[1]); const minor = Number(m[2]); const patch = Number(m[3]);
  if (major > 2100 || minor > 999 || patch > 999) return null;
  return { major, minor, patch };
}

/** MAJOR*1000000 + MINOR*1000 + PATCH — identical to release.yml. */
export function versionCodeFromTag(tag: unknown): number | null {
  const p = parseReleaseTag(tag);
  return p ? p.major * 1_000_000 + p.minor * 1_000 + p.patch : null;
}

export const apkAssetName = (tag: string): string => `chessboom-${tag}-${ARM64_ABI}.apk`;

/** Parses `sha256sum` output ("<64 hex>  <name>" or "<64 hex> *<name>") and returns the hash for `fileName`. */
export function parseSha256Sums(text: string, fileName: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+?)\s*$/.exec(raw);
    if (m && m[2] === fileName) return m[1]!.toLowerCase();
  }
  return null;
}

// ---- release evaluation (pure) -----------------------------------------------------------------------------

export interface UpdateOffer {
  versionName: string; // the tag, e.g. "v1.2.3" (same as the installed versionName, which release.yml sets to the tag)
  versionCode: number;
  apkUrl: string;
  size: number;
  notes: string;
  /** Where SHA256SUMS.txt is downloaded from. */
  sumsUrl: string;
  /** The lowest Android API level this release installs on (its minSdk). */
  floorSdk: number;
}

export type ReleaseVerdict =
  | { kind: 'newer'; offer: UpdateOffer }
  | { kind: 'not-newer' }
  | { kind: 'ignored'; reason: 'draft' | 'prerelease' | 'bad-tag' | 'bad-json' }
  | { kind: 'incomplete'; reason: 'no-apk' | 'no-sums' | 'bad-url' };

interface ReleaseAsset { name?: unknown; size?: unknown; browser_download_url?: unknown }

function isOwnDownloadUrl(u: unknown): u is string {
  return typeof u === 'string' && u.toLowerCase().startsWith(RELEASE_DOWNLOAD_PREFIX_LC);
}

/** Decides what to do with the GitHub "latest release" JSON. Drafts, pre-releases and unparsable tags are ignored. */
export function evaluateRelease(release: unknown, installedVersionCode: number): ReleaseVerdict {
  if (!release || typeof release !== 'object') return { kind: 'ignored', reason: 'bad-json' };
  const r = release as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; body?: unknown; assets?: unknown };
  if (r.draft === true) return { kind: 'ignored', reason: 'draft' };
  if (r.prerelease === true) return { kind: 'ignored', reason: 'prerelease' };
  const code = versionCodeFromTag(r.tag_name);
  if (code === null) return { kind: 'ignored', reason: 'bad-tag' };
  if (code <= installedVersionCode) return { kind: 'not-newer' };
  const tag = r.tag_name as string;
  const assets: ReleaseAsset[] = Array.isArray(r.assets) ? (r.assets as ReleaseAsset[]) : [];
  const apk = assets.find((a) => a && a.name === apkAssetName(tag));
  if (!apk) return { kind: 'incomplete', reason: 'no-apk' };
  const sums = assets.find((a) => a && a.name === SUMS_ASSET_NAME);
  if (!sums) return { kind: 'incomplete', reason: 'no-sums' };
  if (!isOwnDownloadUrl(apk.browser_download_url) || !isOwnDownloadUrl(sums.browser_download_url)) {
    return { kind: 'incomplete', reason: 'bad-url' };
  }
  const size = typeof apk.size === 'number' && Number.isFinite(apk.size) && apk.size > 0 ? Math.floor(apk.size) : 0;
  return {
    kind: 'newer',
    offer: {
      versionName: tag, versionCode: code, apkUrl: apk.browser_download_url, size,
      notes: typeof r.body === 'string' ? r.body : '', sumsUrl: sums.browser_download_url,
      floorSdk: releaseFloorSdk(r.body),
    },
  };
}

// ---- check (network) ----------------------------------------------------------------------------------------

export type UpdateUnknownReason = 'offline' | 'rate-limited' | 'http-error' | 'bad-response' | 'no-release' | 'incomplete-release' | 'no-hash';

export type UpdateCheckResult =
  | { status: 'available'; available: true; versionName: string; versionCode: number; apkUrl: string; sha256: string; size: number; notes: string }
  | { status: 'up-to-date'; available: false }
  /** A newer release exists but it needs a newer Android than this phone has: never offered, never blocking. */
  | { status: 'needs-newer-android'; available: false; requiredSdk: number; deviceSdk: number | null }
  | { status: 'unknown'; available: false; reason: UpdateUnknownReason };

const unknown = (reason: UpdateUnknownReason): UpdateCheckResult => ({ status: 'unknown', available: false, reason });

// The Play button can join this check. Budget the entire metadata lookup,
// including redirects, checksum and pinned-tag retries, not the APK download.
// Native connect/read timeouts alone don't bound DNS or an unresponsive bridge.
const METADATA_BUDGET_MS = 4_000;
function metadataClient(http: HttpClient): HttpClient {
  const deadline = Date.now() + METADATA_BUDGET_MS;
  return {
    async request(req) {
      const remaining = Math.min(METADATA_BUDGET_MS, deadline - Date.now());
      if (remaining <= 0) throw new Error('Update check timed out');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          http.request({ ...req, timeoutMs: remaining }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Update check timed out')), remaining);
          }),
        ]);
      } finally { clearTimeout(timer); }
    },
  };
}

/**
 * One read-only GET of the latest release plus (only if newer) one GET of SHA256SUMS.txt. Never throws: offline,
 * rate limit (403/429), malformed data or a missing hash all yield `unknown` and the app carries on.
 */
export async function checkForUpdate(
  http: HttpClient,
  installed: { versionCode: number },
  device: { sdk: number | null } = { sdk: androidSdkFromUserAgent(typeof navigator === 'undefined' ? null : navigator.userAgent) },
  requiredVersion = 0,
): Promise<UpdateCheckResult> {
  const metadata = metadataClient(http);
  const latest = await readRelease(metadata, installed, device, requiredVersion);
  if (latest.status !== 'needs-newer-android' || requiredVersion <= installed.versionCode) return latest;
  // The newer build may exclude this phone. Revalidate its previously confirmed compatible build.
  const tag = ['v' + Math.floor(requiredVersion / 1_000_000), Math.floor(requiredVersion / 1000) % 1000, requiredVersion % 1000].join('.');
  const pinned = await readRelease(metadata, installed, device, requiredVersion, tag);
  if (pinned.status === 'unknown' && pinned.reason === 'no-release') return latest;
  return pinned;
}

async function readRelease(
  http: HttpClient, installed: { versionCode: number }, device: { sdk: number | null },
  requiredVersion: number, tag?: string,
): Promise<UpdateCheckResult> {
  const url = tag ? LATEST_RELEASE_URL.replace(/latest$/, 'tags/' + tag) : LATEST_RELEASE_URL;
  let json: unknown;
  try {
    const res = await http.request({ method: 'GET', url, headers: { Accept: 'application/vnd.github+json' } });
    if (res.status === 403 || res.status === 429) return unknown('rate-limited');
    if (res.status === 404) return unknown('no-release');
    if (res.status !== 200) return unknown('http-error');
    try { json = JSON.parse(res.body); } catch { return unknown('bad-response'); }
  } catch {
    return unknown('offline');
  }
  if (tag && (json as {tag_name?: unknown} | null)?.tag_name !== tag) return unknown('bad-response');
  const verdict = evaluateRelease(json, installed.versionCode);
  if (verdict.kind === 'not-newer') return { status: 'up-to-date', available: false };
  // Only an exact pinned tag can supply a definitive withdrawal via draft/prerelease.
  if (tag && verdict.kind === 'ignored' && (verdict.reason === 'draft' || verdict.reason === 'prerelease')) return unknown('no-release');
  if (verdict.kind === 'ignored') return requiredVersion > 0 || verdict.reason === 'bad-json' ? unknown('bad-response') : { status: 'up-to-date', available: false };
  if (verdict.kind === 'incomplete') return unknown('incomplete-release');
  const { offer } = verdict;
  // Checked before the checksum fetch: there is nothing to offer when Android will refuse the install anyway.
  if (device.sdk !== null && offer.floorSdk > device.sdk) {
    return { status: 'needs-newer-android', available: false, requiredSdk: offer.floorSdk, deviceSdk: device.sdk };
  }
  let sha: string | null = null;
  try {
    const res = await http.request({ method: 'GET', url: offer.sumsUrl });
    if (res.status === 200) sha = parseSha256Sums(res.body, apkAssetName(offer.versionName));
    else if (res.status === 403 || res.status === 429) return unknown('rate-limited');
  } catch {
    return unknown('offline');
  }
  if (!sha) return unknown('no-hash'); // never offer an update we cannot verify
  return {
    status: 'available', available: true, versionName: offer.versionName, versionCode: offer.versionCode,
    apkUrl: offer.apkUrl, sha256: sha, size: offer.size, notes: offer.notes,
  };
}

// ---- policy (pure) ------------------------------------------------------------------------------------------

export type UpdateGate = 'BLOCK' | 'ASK_LATER' | 'NONE';

/**
 * Sponsor rule (D-26): mandatory update, but never interrupt a game and never need the network to play.
 *  - nothing newer            -> NONE
 *  - the release needs a newer Android than this phone -> NONE (a modal here could never be cleared: the install
 *    fails with INSTALL_FAILED_OLDER_SDK, so the app would be bricked behind it)
 *  - newer, online, no game and no persisted bot-game lock -> BLOCK (full-screen "Update now")
 *  - newer but offline, or a game / bot lock is active     -> ASK_LATER (app keeps working; ask afterwards)
 */
export function shouldBlockForUpdate(s: { available: boolean; online: boolean; gameActive: boolean; botLockActive: boolean; androidTooOld: boolean }): UpdateGate {
  if (!s.available || s.androidTooOld) return 'NONE';
  return s.online && !s.gameActive && !s.botLockActive ? 'BLOCK' : 'ASK_LATER';
}

// ---- native wrappers ----------------------------------------------------------------------------------------

export class AppUpdateError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'AppUpdateError'; }
}

function wrap(e: unknown): AppUpdateError {
  if (e instanceof AppUpdateError) return e;
  const code = (e as { code?: unknown } | null)?.code;
  const msg = e instanceof Error ? e.message : 'update failed';
  return new AppUpdateError(typeof code === 'string' ? code : 'UNKNOWN', msg);
}

export interface AppUpdater {
  /** False off-device (web/demo): the UI must not offer updates there. */
  available(): boolean;
  installedVersion(): Promise<AppUpdateInstalledVersion>;
  canInstall(): Promise<boolean>;
  openInstallSettings(): Promise<void>;
  /** Resolves only after the native side verified the SHA-256. Rejects with AppUpdateError (codes: HASH_MISMATCH, CANCELLED, NETWORK_ERROR, ...). */
  download(offer: { apkUrl: string; sha256: string; size?: number }, onProgress?: (p: AppUpdateProgress) => void): Promise<void>;
  /** Hands the verified file to Android. Returns an unsubscribe function for `onResult` events. */
  install(onResult: (r: AppUpdateInstallResult) => void): Promise<() => void>;
  cancelDownload(): Promise<void>;
}

export function createAppUpdater(plugin: AppUpdatePlugin = AppUpdate, isAvailable: () => boolean = () => hasNativePlugin('AppUpdate')): AppUpdater {
  return {
    available: isAvailable,
    async installedVersion() { try { return await plugin.getInstalledVersion(); } catch (e) { throw wrap(e); } },
    async canInstall() { try { return (await plugin.canInstall()).allowed; } catch (e) { throw wrap(e); } },
    async openInstallSettings() { try { await plugin.openInstallSettings(); } catch (e) { throw wrap(e); } },
    async download(offer, onProgress) {
      const handle = onProgress ? await plugin.addListener('downloadProgress', onProgress) : null;
      try {
        await plugin.download({ url: offer.apkUrl, sha256: offer.sha256, ...(offer.size ? { expectedSize: offer.size } : {}) });
      } catch (e) { throw wrap(e); } finally { await handle?.remove(); }
    },
    async install(onResult) {
      const handle = await plugin.addListener('installResult', onResult);
      try { await plugin.install(); } catch (e) { await handle.remove(); throw wrap(e); }
      return () => { void handle.remove(); };
    },
    async cancelDownload() { try { await plugin.cancelDownload(); } catch (e) { throw wrap(e); } },
  };
}
