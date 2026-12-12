// Capacitor configuration (BRD §2.2, §8). Android only (D-13, D-14).
// No secrets here: the Lichess token lives only in SecureStorePlugin (Android Keystore), Invariant 4.
import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'org.grandmasterforge.app',
  appName: 'Chess Boy',
  webDir: 'dist',
  // H-3: Capacitor's default logging prints plugin call data (incl. the Lichess token on debug builds) to logcat.
  loggingBehavior: 'none',
  // Bundled assets only; never point the WebView at a remote server (Invariant 1).
  server: {
    androidScheme: 'https',
    cleartext: false,
  },
  android: {
    // webContentsDebuggingEnabled is left unset: Capacitor enables it only for debuggable (debug) builds.
    allowMixedContent: false,
    captureInput: false,
    // Android-specific setting overrides the global one; keep both 'none'.
    loggingBehavior: 'none',
  },
  plugins: {
    // Native HTTP for every Lichess call (Invariant 4: no WebView fetch for Lichess, no CORS).
    // The adapter in app/src/platform/capacitorHttp.ts calls CapacitorHttp.request explicitly;
    // enabling the global patch additionally routes any stray fetch/XHR through native code.
    CapacitorHttp: { enabled: true },
    CapacitorCookies: { enabled: false },
    CapacitorSQLite: {
      // Plain (unencrypted) on-device DB; secrets never go in SQLite. No biometric unlock.
      androidIsEncryption: false,
      androidBiometric: { biometricAuth: false },
    },
  },
};

export default config;
