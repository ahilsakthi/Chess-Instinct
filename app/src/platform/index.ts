// Android platform adapters (ANDROID workstream). The integrator wires these into the app at start-up;
// domain code keeps depending only on app/src/shared/platform.ts interfaces.
export { createCapacitorHttpClient, HttpTransportError } from './capacitorHttp';
export { createSecretStore, createNativeSecretStore, createMemorySecretStore } from './secureStore';
export {
  createNativeEngine, isNativeEngineAvailable,
  NativeEngineCrashedError, NativeEngineUnavailableError, NativeEngineTimeoutError,
  type NativeEngineOptions,
} from './nativeEngine';
export { watchAppLifecycle, type LifecycleCallbacks } from './lifecycle';
export { onDeepLink, deepLinksAvailable, OAUTH_REDIRECT_PREFIX, SHARE_IMPORT_PREFIX, parseSharedPgnUrl } from './deepLinks';
export { createBackgroundJobNotifier, type BackgroundJobNotifier, type JobProgress } from './analysisService';
export {
  configureBackgroundSync, setBackgroundSyncCursor, getBackgroundSyncStatus, resetBackgroundSync,
  drainStagedGames, splitNdjson, backgroundSyncAvailable, type BackgroundSyncSettings, type DrainResult,
} from './syncStaging';
export { exportFile, exportTextFile, pickFile, backupFileName, nativeFileExportAvailable, purgeBackupCache, BACKUP_MIME, type ExportResult } from './backupShare';
export { createNativeNdjsonStreamClient, parseLichessStreamUrl, closeAllLichessStreams } from './lichessStream';
export { createReminderScheduler, type ReminderScheduler, type LocalNotificationsLike } from './reminders';
export { planReminders, REMINDER_IDS, REMINDER_TIMES, type ReminderSpec } from './reminderPlan';
export { keepScreenOn, allowScreenOff } from './keepAwake';
export { createConnectivity } from './connectivity';
export { createGoogleAuth, allowedGoogleRequest } from './googleAuth';
export { isNative, hasNativePlugin } from './plugins';
export {
  createAppUpdater, checkForUpdate, shouldBlockForUpdate, parseReleaseTag, versionCodeFromTag, parseSha256Sums, evaluateRelease,
  plainNotes, NOTES_MAX_LINES,
  AppUpdateError, LATEST_RELEASE_URL, ANDROID_FLOOR_SDK, androidReleaseName, androidSdkFromUserAgent, releaseFloorSdk,
  type AppUpdater, type UpdateCheckResult, type UpdateGate, type UpdateOffer, type UpdateUnknownReason,
  type AppUpdateInstallResult, type AppUpdateInstalledVersion, type AppUpdateProgress,
} from './appUpdate';
