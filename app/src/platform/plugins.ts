// Typed handles for the app's own Kotlin plugins (android/app/src/main/java/org/grandmasterforge/app/**)
// and for optional official plugins that are used only when present (feature detection).
// Only modules under app/src/platform may import @capacitor/core (AGENTS.md: domain code never imports Capacitor).
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { App } from '@capacitor/app';
import type { HttpResponse } from '../shared/platform';
import type { GoogleAccount, GoogleAuthorizedRequest } from '../shared/types';

export type { PluginListenerHandle };

export interface EngineAvailability { available: boolean; reason?: string; abi?: string; binary?: string; weights?: string }
export interface EngineExitEvent { code: number; crashed: boolean; willRestart: boolean }

/** StockfishPlugin.kt / Lc0Plugin.kt — UCI over stdin/stdout of a native child process. */
export interface NativeUciPlugin {
  isAvailable(opts?: { weights?: string }): Promise<EngineAvailability>;
  start(opts?: { weights?: string }): Promise<{ running: boolean }>;
  send(opts: { command: string }): Promise<void>;
  stop(): Promise<void>;
  quit(): Promise<void>;
  kill?(): Promise<void>;
  isRunning(): Promise<{ running: boolean }>;
  addListener(event: 'output', fn: (e: { lines: string[] }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'exit', fn: (e: EngineExitEvent) => void): Promise<PluginListenerHandle>;
  addListener(event: 'restarted', fn: () => void): Promise<PluginListenerHandle>;
}

/** SecureStorePlugin.kt — Android Keystore AES-GCM. */
export interface SecureStorePlugin {
  get(opts: { key: string }): Promise<{ value: string | null }>;
  set(opts: { key: string; value: string }): Promise<void>;
  remove(opts: { key: string }): Promise<void>;
  clear(): Promise<void>;
}

export type NotificationPermission = 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale';

/** AnalysisServicePlugin.kt — foreground service with progress notification. */
export interface AnalysisServicePlugin {
  start(opts: { title?: string; text?: string; progress?: number; total?: number; jobId?: string }): Promise<void>;
  update(opts: { title?: string; text?: string; progress?: number; total?: number; jobId?: string }): Promise<void>;
  stop(): Promise<void>;
  isRunning(): Promise<{ running: boolean }>;
  checkNotificationPermission(): Promise<{ notifications: NotificationPermission }>;
  requestNotificationPermission(): Promise<{ notifications: NotificationPermission }>;
  addListener(event: 'cancelRequested' | 'timeout', fn: (payload: {jobId?: string}) => void): Promise<PluginListenerHandle>;
}

export interface LichessSyncStatus {
  enabled: boolean;
  username: string | null;
  sinceMs: number;
  requireUnmetered: boolean;
  lastRunAt: number | null;
  lastResult: string | null;
  lastGameCount: number;
}

/** LichessSyncPlugin.kt — WorkManager daily import + staging files. */
export interface LichessSyncPlugin {
  configure(opts: { enabled?: boolean; username?: string; sinceMs?: number; tokenKey?: string; requireUnmetered?: boolean }): Promise<LichessSyncStatus>;
  setCursor(opts: { sinceMs: number }): Promise<LichessSyncStatus>;
  status(): Promise<LichessSyncStatus>;
  runNow(): Promise<void>;
  listStaged(): Promise<{ files: { name: string; bytes: number }[] }>;
  /** Paged: pass the previous page's nextOffset until done (a page always ends on a line boundary). */
  readStaged(opts: { name: string; offset?: number; maxBytes?: number }): Promise<{ ndjson: string; nextOffset: number; done: boolean }>;
  deleteStaged(opts: { name: string }): Promise<void>;
  quarantineStaged(opts: { name: string }): Promise<void>;
  reset(): Promise<void>;
}

export type LichessStreamEndReason = 'closed' | 'eof' | 'http' | 'timeout' | 'error';

/**
 * LichessStreamPlugin.kt: native NDJSON streams. JS names a game (or the account event stream); the native
 * side fixes the host, the allowed paths and reads the OAuth token itself, so no token crosses the bridge.
 */
export interface LichessStreamPlugin {
  open(opts: { gameId: string } | { events: true }): Promise<{ id: string }>;
  close(opts: { id: string }): Promise<void>;
  closeAll(): Promise<void>;
  addListener(event: 'line', fn: (e: { id: string; line: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'end', fn: (e: { id: string; reason: LichessStreamEndReason; status: number }) => void): Promise<PluginListenerHandle>;
}

/** KeepAwakePlugin.kt */
export interface KeepAwakePlugin {
  keepAwake(): Promise<void>;
  allowSleep(): Promise<void>;
  isKeptAwake(): Promise<{ isKeptAwake: boolean }>;
}

/** BackupFilePlugin.kt — SAF save/open + share sheet. `data` is Base64. */
export interface BackupFilePlugin {
  addListener?(event: 'backupWriting', fn: (e: { id: string }) => void): Promise<PluginListenerHandle>;
  saveAs(opts: { fileName: string; mimeType?: string; data?: string; transferId?: string }): Promise<{ saved: boolean; uri?: string }>;
  share(opts: { fileName: string; mimeType?: string; data?: string; transferId?: string }): Promise<{ shared: boolean }>;
  pick(opts?: { mimeTypes?: string[]; staged?: boolean }): Promise<{ cancelled: true } | { cancelled: false; name: string | null; size: number; data?: string; transferId?: string }>;
  beginTransfer?(opts: { size: number }): Promise<{ id: string }>;
  appendTransfer?(opts: { id: string; offset: number; data: string }): Promise<{ nextOffset: number }>;
  readTransfer?(opts: { id: string; offset: number; maxBytes: number }): Promise<{ data: string; nextOffset: number; done: boolean }>;
  releaseTransfer?(opts: { id: string }): Promise<void>;
  purgeCache?(): Promise<void>;
}

export interface AppUpdateInstalledVersion { versionCode: number; versionName: string }
export interface AppUpdateDownloadResult { size: number; sha256: string; host: string }
export interface AppUpdateProgress { received: number; /** -1 when the server did not say. */ total: number }
export type AppUpdateInstallStatus =
  | 'pending_user_action' | 'success' | 'aborted' | 'incompatible' | 'conflict' | 'storage' | 'invalid' | 'blocked' | 'failure';
export interface AppUpdateInstallResult { status: AppUpdateInstallStatus; code: number; message: string }

/** UpdatePlugin.kt — in-app update (BRD D-26): download from the project's GitHub Releases, hand to PackageInstaller. */
export interface AppUpdatePlugin {
  getInstalledVersion(): Promise<AppUpdateInstalledVersion>;
  canInstall(): Promise<{ allowed: boolean }>;
  openInstallSettings(): Promise<void>;
  download(opts: { url: string; sha256: string; expectedSize?: number }): Promise<AppUpdateDownloadResult>;
  install(): Promise<{ started: boolean; sessionId: number }>;
  cancelDownload(): Promise<void>;
  addListener(event: 'downloadProgress', fn: (e: AppUpdateProgress) => void): Promise<PluginListenerHandle>;
  addListener(event: 'installResult', fn: (e: AppUpdateInstallResult) => void): Promise<PluginListenerHandle>;
}

// ---- optional official plugins (proposed in the ANDROID hand-off; used only if installed) ----------------
/** Subset of @capacitor/app. */
export interface AppPluginLike {
  addListener(event: 'appStateChange', fn: (s: { isActive: boolean }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'appUrlOpen', fn: (e: { url: string }) => void): Promise<PluginListenerHandle>;
  getLaunchUrl(): Promise<{ url: string } | undefined>;
}
/** Subset of @capacitor/network. */
export interface NetworkPluginLike {
  getStatus(): Promise<{ connected: boolean; connectionType: string }>;
  addListener(event: 'networkStatusChange', fn: (s: { connected: boolean; connectionType: string }) => void): Promise<PluginListenerHandle>;
}

export const isNative = (): boolean => Capacitor.isNativePlatform();
/** True when the named plugin is implemented natively in this build. */
export const hasNativePlugin = (name: string): boolean => Capacitor.isNativePlatform() && Capacitor.isPluginAvailable(name);

export const Stockfish = registerPlugin<NativeUciPlugin>('Stockfish');
export const Lc0 = registerPlugin<NativeUciPlugin>('Lc0');
export const SecureStore = registerPlugin<SecureStorePlugin>('SecureStore');
export const AnalysisService = registerPlugin<AnalysisServicePlugin>('AnalysisService');
export const LichessSync = registerPlugin<LichessSyncPlugin>('LichessSync');
export const LichessStream = registerPlugin<LichessStreamPlugin>('LichessStream');
export const KeepAwake = registerPlugin<KeepAwakePlugin>('KeepAwake');
export const BackupFile = registerPlugin<BackupFilePlugin>('BackupFile');
export const AppUpdate = registerPlugin<AppUpdatePlugin>('AppUpdate');
export const AppPlugin: AppPluginLike = App;
export const NetworkPlugin = registerPlugin<NetworkPluginLike>('Network');
export interface GoogleAuthNativePlugin {
  signIn(): Promise<GoogleAccount>;
  restore(): Promise<{ account: GoogleAccount | null }>;
  signOut(): Promise<void>;
  beginTransfer?(): Promise<{ id: string }>;
  appendTransfer?(part: { id: string; index: number; chunk: string }): Promise<void>;
  readTransfer?(part: { id: string; index: number }): Promise<{ chunk: string; done: boolean }>;
  closeTransfer?(part: { id: string }): Promise<void>;
  request(request: GoogleAuthorizedRequest & { transferId?: string; download?: boolean }): Promise<HttpResponse & { responseBytes?: number; transferId?: string }>;
  consumeCrash?(): Promise<{ crash: { id: string; time: string; build: string; message: string } | null }>;
}
export const GoogleAuthNative = registerPlugin<GoogleAuthNativePlugin>('GoogleAuth');
