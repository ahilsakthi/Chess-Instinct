// Android (Capacitor) wiring for the real services. Loaded only when Capacitor.isNativePlatform() is true
// (main.tsx imports this module dynamically, so the plain-browser demo never loads native adapters).
import { CapacitorSQLite, SQLiteConnection } from '@capacitor-community/sqlite';
import { Browser } from '@capacitor/browser';
import { Preferences } from '@capacitor/preferences';
import sqlWasmUrl from 'sql.js/dist/sql-wasm-browser.wasm?url';
import stockfishJsUrl from 'stockfish/bin/stockfish-19-lite-single.js?url';
import stockfishWasmUrl from 'stockfish/bin/stockfish-19-lite-single.wasm?url';
import { openCapacitorDb } from '../data/capacitorDb';
import { migrate } from '../data/migrate';
import { prepareRestoreDb } from '../data/prepareRestoreDb';
import { EngineBridge } from '../engine/engineBridge';
import { wasmEngineFactory, type WorkerLike } from '../engine/wasmEngine';
import {
  closeAllLichessStreams, createBackgroundJobNotifier, createCapacitorHttpClient, createConnectivity, createNativeEngine,
  createAppUpdater, createNativeNdjsonStreamClient, createReminderScheduler, createSecretStore, drainStagedGames, exportFile, hasNativePlugin,
  isNativeEngineAvailable, onDeepLink, OAUTH_REDIRECT_PREFIX, resetBackgroundSync, watchAppLifecycle,
  configureBackgroundSync, setBackgroundSyncCursor, purgeBackupCache,
} from '../platform';
import { createAssetPackSource } from '../data/puzzlePack';
import { createPuzzlePackReader } from '../platform/puzzlePackDownload';
import type { AppServices } from '../ui/services';
import { createRealServices, type NativeServiceExtras, type RealServicesHandle } from './realServices';
import { nativeGoogleAuth } from './nativeGoogleAuth';
import { firstPlayablePaint } from '../ui/firstPlayablePaint';
import { safeRenderErrorName } from '../components/common/ScreenGuard';
import { useNav } from '../ui/stores';

const DB_NAME = 'grandmaster_forge';
const OAUTH_TIMEOUT_MS = 5 * 60_000;

// The live database uses Capacitor SQLite. Load the bundled SQL.js adapter
// only when a backup or cloud operation actually needs a disposable copy.
async function openTemporaryDb(bytes?: Uint8Array) {
  const { openSqlJsDb } = await import('../data/sqljsDb');
  return openSqlJsDb(bytes, { locateFile: () => sqlWasmUrl });
}

/** Waits for the OAuth redirect deep link after opening the Lichess authorize page in the system browser. */
function openAndWaitForRedirect(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const state = new URL(url).searchParams.get('state');
    if (!state) { reject(new Error('Lichess sign-in could not be started.')); return; }
    let finished = false;
    let stop: () => void = () => undefined;
    let removeFinished: (() => Promise<void>) | undefined;
    const cleanup = () => { clearTimeout(timer); stop(); void removeFinished?.(); };
    const fail = (message: string) => { if (finished) return; finished = true; cleanup(); reject(new Error(message)); };
    const timer = setTimeout(() => fail('Lichess sign-in timed out.'), OAUTH_TIMEOUT_MS);
    stop = onDeepLink((link) => {
      let callback: URL; try { callback = new URL(link); } catch { return; }
      const target = new URL(OAUTH_REDIRECT_PREFIX);
      if (finished || callback.protocol !== target.protocol || callback.host !== target.host || callback.pathname !== target.pathname || callback.searchParams.get('state') !== state) return;
      finished = true; cleanup();
      // The browser tab has done its job once it hands us the code.
      void Browser.close().catch(() => undefined);
      resolve(link);
    });
    // Open the authorize page in a real browser tab. window.open is not reliable inside an Android WebView (no multiple
    // windows), so the sign-in page never appeared. Browser.open uses a Chrome custom tab and keeps the app in memory, so
    // the org.grandmasterforge.app://oauth/callback deep link brings the player straight back here.
    void Browser.addListener('browserFinished', () => fail('Lichess sign-in was closed.')).then((listener) => {
      if (finished) void listener.remove(); else removeFinished = () => listener.remove();
    }).catch(() => fail('Lichess sign-in could not be opened.'));
    void Browser.open({ url }).catch(() => fail('Lichess sign-in could not be opened.'));
  });
}

export async function createNativeServices(): Promise<{ services: AppServices & NativeServiceExtras; handle: RealServicesHandle }> {
  performance.mark('chess:native');
  const updater = createAppUpdater();
  // These device probes are independent. Keep service creation behind migration
  // and account setup, without serializing the bridge round trips.
  const [db, nativeOk, installed, googleAuth] = await Promise.all([
    openCapacitorDb({ sqlite: new SQLiteConnection(CapacitorSQLite), database: DB_NAME })
      .then(async (connection) => { await migrate(connection); return connection; }),
    isNativeEngineAvailable('Stockfish'),
    updater.installedVersion().catch(() => ({ versionName: 'development', versionCode: 0 })),
    nativeGoogleAuth(),
  ]);
  performance.mark('chess:database');
  const engine = new EngineBridge({
    ...(nativeOk ? { native: () => createNativeEngine({ engine: 'Stockfish' }) } : {}),
    wasm: wasmEngineFactory(() => new Worker(`${stockfishJsUrl}#${encodeURIComponent(stockfishWasmUrl)}`) as unknown as WorkerLike, { engineVersion: 'stockfish.js 19 lite-single' }),
  });
  const optionalPuzzlePackReader = createPuzzlePackReader();
  const staging = prepareRestoreDb(openTemporaryDb);
  const handle = await createRealServices({
    db, engine, nativeEngineConfigured: nativeOk,
    updater, googleAuth, beginnerFeatures: true, firstPaint: firstPlayablePaint,
    updatePolicyStore: {
      get: async (key) => (await Preferences.get({ key })).value,
      set: async (key, value) => Preferences.set({ key, value }),
      remove: async (key) => Preferences.remove({ key }),
    },
    buildNumber: `${installed.versionName} (${installed.versionCode})`,
    secrets: createSecretStore(), http: createCapacitorHttpClient(), connectivity: createConnectivity(),
    openBytes: openTemporaryDb,
    createTempDb: staging.open,
    warmRestoreEngine: staging.warm,
    watchLifecycle: (cb) => watchAppLifecycle(cb),
    drainStagedGames, resetBackgroundSync, configureBackgroundSync, setBackgroundSyncCursor,
    notifier: createBackgroundJobNotifier(), // permission request + Cancel / timeout aborts are wired inside createRealServices (H-5)
    // C-4: native NDJSON streaming for bot sparring (the plugin reads the token itself and fixes host + paths). Without the
    // native plugin (older APK) bot sparring reports itself unavailable instead of failing.
    ...(hasNativePlugin('LichessStream') ? { stream: createNativeNdjsonStreamClient() } : {}),
    closeStreams: closeAllLichessStreams,
    // C-3: the pack the build ships inside the app (app/public/packs → <webroot>/packs); a plain fetch of our own asset.
    puzzlePack: { source: createAssetPackSource({ base: import.meta.env.BASE_URL }), yieldMs: 30, startDelayMs: 4000 },
    ...(optionalPuzzlePackReader ? { optionalPuzzlePackReader } : {}),
    // H-10: tournament + weekly-backup reminders (inexact local notifications).
    reminders: createReminderScheduler(),
    // C-1: backup / self-report / explanation reports leave the app only through the native exporter.
    exportFile, purgeBackupCache,
    oauthRedirect: { redirectUri: OAUTH_REDIRECT_PREFIX, openAndWait: openAndWaitForRedirect },
    benchmarkOptions: { cores: Math.max(1, globalThis.navigator?.hardwareConcurrency ?? 1) },
  });
  const stopOAuthResume = onDeepLink((url) => {
    if (!url.startsWith(OAUTH_REDIRECT_PREFIX)) return;
    void handle.services.lichess.resumeSignIn?.(url).then((account) => {
      if (account) void Browser.close().catch(() => undefined);
    }).catch(() => { void handle.services.reportError?.({ screen: 'Settings', action: 'Lichess sign-in', message: 'Lichess sign-in could not finish.' }).catch(() => undefined); });
  });
  const reportCrash = (reason: unknown, action: string) => {
    // A raw exception can contain player names, imported PGN or credentials. Only its built-in category is recorded.
    void handle.services.reportError?.({ screen: useNav.getState().route, action, message: `Unexpected ${safeRenderErrorName(reason)}` }).catch(() => undefined);
  };
  const onError = (event: ErrorEvent) => reportCrash(event.error, 'Application error');
  const onRejection = (event: PromiseRejectionEvent) => reportCrash(event.reason, 'Unhandled promise');
  globalThis.addEventListener?.('error', onError);
  globalThis.addEventListener?.('unhandledrejection', onRejection);
  const dispose = handle.dispose;
  handle.dispose = () => {
    stopOAuthResume(); globalThis.removeEventListener?.('error', onError); globalThis.removeEventListener?.('unhandledrejection', onRejection); dispose();
  };
  // Page teardown: drop every native stream. (Only streams: a WebView can fire pagehide without dying, and the bot bridge
  // simply reconnects after a drop, whereas dispose() would also stop the lifecycle watcher that freezes the game clock.)
  globalThis.addEventListener?.('pagehide', (e) => { if (!(e as PageTransitionEvent).persisted) void closeAllLichessStreams(); });
  return { services: handle.services, handle };
}
