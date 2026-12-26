package org.grandmasterforge.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.content.res.Configuration
import android.os.Bundle
import androidx.core.view.WindowCompat
import com.getcapacitor.BridgeActivity
import org.grandmasterforge.app.background.AnalysisServicePlugin
import org.grandmasterforge.app.background.LichessSyncPlugin
import org.grandmasterforge.app.backup.BackupFilePlugin
import org.grandmasterforge.app.device.KeepAwakePlugin
import org.grandmasterforge.app.device.BoardFeedbackPlugin
import org.grandmasterforge.app.engine.Lc0Plugin
import org.grandmasterforge.app.engine.StockfishPlugin
import org.grandmasterforge.app.lichess.LichessStreamPlugin
import org.grandmasterforge.app.puzzles.PuzzlePackDownloadPlugin
import org.grandmasterforge.app.secure.SecureStorePlugin
import org.grandmasterforge.app.update.UpdatePlugin
import org.grandmasterforge.app.google.GoogleAuthPlugin
import org.grandmasterforge.app.google.NativeCrashBreadcrumb
import org.grandmasterforge.app.qa.registerQaFixture

/**
 * Single activity hosting the Capacitor WebView. Local (in-app) plugins must be registered
 * before super.onCreate(); npm plugins are registered automatically from capacitor.plugins.json.
 */
class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        NativeCrashBreadcrumb.install(applicationContext)
        registerPlugin(StockfishPlugin::class.java)
        registerPlugin(Lc0Plugin::class.java)
        registerPlugin(SecureStorePlugin::class.java)
        registerPlugin(AnalysisServicePlugin::class.java)
        registerPlugin(LichessSyncPlugin::class.java)
        registerPlugin(KeepAwakePlugin::class.java)
        registerPlugin(BoardFeedbackPlugin::class.java)
        registerPlugin(BackupFilePlugin::class.java)
        registerPlugin(LichessStreamPlugin::class.java)
        registerPlugin(UpdatePlugin::class.java)
        registerPlugin(PuzzlePackDownloadPlugin::class.java)
        registerPlugin(GoogleAuthPlugin::class.java)
        registerQaFixture()
        // Share-to-app (FR-LICH-05): a shared PGN becomes a grandmasterforge://import?pgn=... VIEW intent BEFORE the bridge
        // reads the launch intent, so the web layer receives it like any deep link (app/src/platform/deepLinks.ts).
        shareToImportIntent(intent)?.let { intent = it }
        super.onCreate(savedInstanceState)
        applySystemBarInsets()
        // Opt-in local profiling only. No WebView debugging, URLs, route names
        // or account data. Sample once after startup to avoid polling the UI.
        if (android.util.Log.isLoggable("ChessStartup", android.util.Log.DEBUG)) {
            val web = bridge.webView
            web.postDelayed({
                if (!isFinishing && !isDestroyed) {
                    web.evaluateJavascript(
                        """['boot','native','database','identity','profile','catalogue','linked','recovery','services-ready','screen-ready','playable'].map(s=>Math.round(performance.getEntriesByName('chess:'+s)[0]?.startTime??-1)).concat(Math.round(performance.now()))"""
                    ) { sample ->
                        if (sample != null && sample.matches(Regex("""\[-?\d+(,-?\d+){11}\]"""))) {
                            // Include the native launch and WebView creation in cold-start
                            // samples. Callback latency makes this a conservative estimate.
                            val elapsed = android.os.SystemClock.elapsedRealtime() - android.os.Process.getStartElapsedRealtime()
                            val marks = sample.drop(1).dropLast(1).split(',')
                            val playable = marks[10].toLong()
                            val coldMs = if (playable < 0) -1L else elapsed - marks.last().toLong() + playable
                            android.util.Log.d("ChessStartup", "${marks.take(11)} processToPlayableMs=$coldMs")
                        }
                    }
                }
            }, 20000L)
        }
    }

    /**
     * Android 15+ draws apps edge to edge. Capacitor pads the window by the system bars (the page must not ask for
     * viewport-fit=cover); this paints the strip behind the bars in the app's own background and picks dark or light bar icons.
     */
    @Suppress("DEPRECATION")
    private fun applySystemBarInsets() {
        val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        val background = getColor(R.color.chess_shell_background)
        window.decorView.setBackgroundColor(background)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            window.statusBarColor = background
            window.navigationBarColor = background
        }
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = !night
            isAppearanceLightNavigationBars = !night
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applySystemBarInsets()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(shareToImportIntent(intent) ?: intent)
    }

    /** Turns ACTION_SEND text (or a shared .pgn file) into the import deep link; null for every other intent. */
    private fun shareToImportIntent(src: Intent): Intent? {
        if (src.action != Intent.ACTION_SEND) return null
        val text = src.getStringExtra(Intent.EXTRA_TEXT) ?: readSharedStream(src) ?: return null
        val capped = if (text.length > MAX_SHARED_CHARS) text.substring(0, MAX_SHARED_CHARS) else text
        return Intent(src).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse("grandmasterforge://import?pgn=" + Uri.encode(capped))
        }
    }

    /**
     * Reads a shared .pgn stream. Only content:// URIs from another app are read (never file://, and never this app's own
     * FileProvider, which would let a crafted share read the app's exported backups). The read runs on a worker thread and the
     * main thread waits at most READ_TIMEOUT_SECONDS, so a slow or cloud-backed provider cannot freeze the launch into an ANR.
     */
    private fun readSharedStream(src: Intent): String? {
        val uri: Uri = try {
            (if (Build.VERSION.SDK_INT >= 33) src.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            else @Suppress("DEPRECATION") src.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)) ?: return null
        } catch (e: Exception) {
            return null // ClassCastException when EXTRA_STREAM holds something other than a Uri
        }
        if (uri.scheme != "content") return null
        // URI authorities are case-insensitive: "ORG.GRANDMASTERFORGE.APP.FILEPROVIDER" must not slip past this check.
        if (uri.authority?.equals("$packageName.fileprovider", ignoreCase = true) == true) return null
        val executor = java.util.concurrent.Executors.newSingleThreadExecutor()
        return try {
            val task = executor.submit(java.util.concurrent.Callable<String?> {
                contentResolver.openInputStream(uri)?.use { input ->
                    val out = java.io.ByteArrayOutputStream()
                    val buf = ByteArray(8192)
                    while (out.size() < MAX_SHARED_CHARS) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                    }
                    out.toString(Charsets.UTF_8.name())
                }
            })
            try {
                task.get(READ_TIMEOUT_SECONDS, java.util.concurrent.TimeUnit.SECONDS)
            } catch (e: Exception) {
                task.cancel(true)
                null
            }
        } catch (e: Exception) {
            null
        } finally {
            executor.shutdownNow()
        }
    }

    private companion object {
        const val MAX_SHARED_CHARS = 200_000
        const val READ_TIMEOUT_SECONDS = 2L
    }

    override fun onResume() {
        super.onResume()
        AppVisibility.isForeground = true
        // Account selection resumes the activity. Sample after the restore, without
        // polling the WebView or logging user data or time spent in the picker.
        if (android.util.Log.isLoggable("ChessStartup", android.util.Log.DEBUG)) {
            val web = bridge.webView
            web.postDelayed({
                if (!isFinishing && !isDestroyed && web.isAttachedToWindow) {
                    web.evaluateJavascript(
                        """(() => {
                            const last = key => performance.getEntriesByName(key).slice(-1)[0]?.startTime;
                            const start = last('restore:identity');
                            // Marks are scoped to this document. A picker can resume
                            // the same WebView several times during one sign-in.
                            if (start == null || last('restore:sampled') >= start ||
                                !(last('restore:ready') >= start) || !(last('chess:playable') >= start)) return null;
                            performance.mark('restore:sampled');
                            return ['bound','head','quick','staged','copied','applied','synced','seeded','ready','playable']
                              .map(key => {
                                const t = last((key === 'playable' ? 'chess:' : 'restore:') + key);
                                return t >= start ? Math.round(t - start) : -1;
                              });
                        })()"""
                    ) { sample ->
                        if (sample != null && sample.matches(Regex("""\[-?\d+(,-?\d+){9}\]"""))) {
                            android.util.Log.d("ChessStartup", "restoreFromIdentityMs=$sample")
                        }
                    }
                }
            }, 25000L)
        }
    }

    override fun onPause() {
        AppVisibility.isForeground = false
        super.onPause()
    }
}
