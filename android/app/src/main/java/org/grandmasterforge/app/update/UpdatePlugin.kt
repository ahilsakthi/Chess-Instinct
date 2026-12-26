package org.grandmasterforge.app.update

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.result.ActivityResult
import com.getcapacitor.annotation.ActivityCallback
import androidx.core.content.ContextCompat
import androidx.core.content.pm.PackageInfoCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.grandmasterforge.app.numberLong
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * In-app updates (BRD D-26). The new APK comes only from the project's own GitHub Releases:
 *  1. download(): HTTPS stream into cache/updates/, redirects only inside UpdateUrlPolicy.ALLOWED_HOSTS,
 *     SHA-256 (from SHA256SUMS.txt, read by the TypeScript side) verified before the call resolves.
 *  2. install(): re-verifies the file, then hands it to Android's PackageInstaller. Android shows its own
 *     "Install" screen; the user taps once. Android refuses an APK signed with a different key.
 * Nothing here runs unless JS calls it, and JS only does so when no game is in progress.
 */
@CapacitorPlugin(name = "AppUpdate")
class UpdatePlugin : Plugin() {

    private val executor = Executors.newSingleThreadExecutor()
    private val downloading = AtomicBoolean(false)
    private val cancelRequested = AtomicBoolean(false)
    @Volatile private var activeConnection: HttpURLConnection? = null
    private var receiverRegistered = false

    private val resultReceiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            handleInstallResult(ctx, intent)
        }
    }

    override fun load() {
        // Old downloads and partial files are never kept across launches (also removes the APK of the
        // version we just replaced).
        executor.execute { updatesDir().listFiles()?.forEach { it.delete() } }
        val filter = IntentFilter(ACTION_INSTALL_RESULT)
        ContextCompat.registerReceiver(context, resultReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        receiverRegistered = true
    }

    override fun handleOnDestroy() {
        cancelRequested.set(true)
        activeConnection?.disconnect()
        if (receiverRegistered) {
            try { context.unregisterReceiver(resultReceiver) } catch (_: IllegalArgumentException) { /* already gone */ }
            receiverRegistered = false
        }
        executor.shutdownNow()
        super.handleOnDestroy()
    }

    // ---- queries -------------------------------------------------------------------------------------

    @PluginMethod
    fun getInstalledVersion(call: PluginCall) {
        try {
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            call.resolve(JSObject().apply {
                put("versionCode", PackageInfoCompat.getLongVersionCode(info))
                put("versionName", info.versionName ?: "")
            })
        } catch (e: Exception) {
            call.reject("could not read installed version", "VERSION_UNAVAILABLE", e)
        }
    }

    @PluginMethod
    fun canInstall(call: PluginCall) {
        call.resolve(JSObject().apply { put("allowed", context.packageManager.canRequestPackageInstalls()) })
    }

    @PluginMethod
    fun openInstallSettings(call: PluginCall) {
        try {
            if (context.packageManager.canRequestPackageInstalls()) {
                call.resolve()
                return
            }
            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.packageName))
            startActivityForResult(call, intent, "onInstallSettingsResult")
        } catch (e: Exception) {
            call.reject("could not open the install settings", "SETTINGS_UNAVAILABLE", e)
        }
    }

    // Android may report cancellation even after a grant. Signal only that
    // Settings returned, so the gate checks PackageManager for the actual state.
    @ActivityCallback
    fun onInstallSettingsResult(call: PluginCall?, @Suppress("UNUSED_PARAMETER") result: ActivityResult) {
        call?.resolve()
    }

    // ---- download ------------------------------------------------------------------------------------

    @PluginMethod
    fun download(call: PluginCall) {
        val rawUrl = call.getString("url")
        val sha = call.getString("sha256")
        val expectedSize = call.numberLong("expectedSize")
        val startUrl = rawUrl?.let { UpdateUrlPolicy.parseAllowed(it) }
        if (startUrl == null) {
            call.reject("update URL is not allowed", "URL_NOT_ALLOWED")
            return
        }
        if (sha == null || !UpdateUrlPolicy.isSha256Hex(sha)) {
            call.reject("a SHA-256 checksum is required", "BAD_ARGS")
            return
        }
        if (expectedSize != null && (expectedSize <= 0 || expectedSize > MAX_BYTES)) {
            call.reject("expectedSize out of range", "BAD_ARGS")
            return
        }
        if (!downloading.compareAndSet(false, true)) {
            call.reject("a download is already running", "BUSY")
            return
        }
        cancelRequested.set(false)
        try {
            executor.execute {
                try {
                    runDownload(call, startUrl, sha.lowercase(), expectedSize)
                } finally {
                    activeConnection = null
                    downloading.set(false)
                }
            }
        } catch (e: Exception) {
            downloading.set(false)
            call.reject("could not start download", "IO_ERROR", e)
        }
    }

    private fun runDownload(call: PluginCall, startUrl: URL, expectedSha: String, expectedSize: Long?) {
        val dir = updatesDir()
        val part = File(dir, PART_NAME)
        val apk = File(dir, APK_NAME)
        val sidecar = File(dir, SHA_NAME)
        fun fail(message: String, code: String, cause: Exception? = null) {
            part.delete(); apk.delete(); sidecar.delete()
            call.reject(message, code, cause)
        }
        try {
            if (!dir.isDirectory && !dir.mkdirs()) { fail("could not create the update folder", "IO_ERROR"); return }
            part.delete(); apk.delete(); sidecar.delete()

            val (conn, finalUrl) = openFollowingRedirects(startUrl) ?: run {
                fail(if (cancelRequested.get()) "download cancelled" else "update server refused the request or redirected outside GitHub",
                    if (cancelRequested.get()) "CANCELLED" else "DOWNLOAD_REFUSED")
                return
            }
            activeConnection = conn
            try {
                val declared = conn.contentLengthLong // -1 when unknown
                if (declared > MAX_BYTES) {
                    fail("update file is too large", "TOO_LARGE"); return
                }
                if (declared >= 0 && expectedSize != null && declared != expectedSize) {
                    fail("update size does not match the release", "SIZE_MISMATCH"); return
                }
                val total = if (declared >= 0) declared else (expectedSize ?: -1L)
                val digest = MessageDigest.getInstance("SHA-256")
                var received = 0L
                var lastEmit = 0L
                conn.inputStream.use { input ->
                    FileOutputStream(part).use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            if (cancelRequested.get()) { fail("download cancelled", "CANCELLED"); return }
                            val n = input.read(buf)
                            if (n < 0) break
                            received += n
                            if (received > MAX_BYTES) { fail("update file is too large", "TOO_LARGE"); return }
                            digest.update(buf, 0, n)
                            out.write(buf, 0, n)
                            val now = System.currentTimeMillis()
                            if (now - lastEmit >= PROGRESS_INTERVAL_MS) {
                                lastEmit = now
                                emitProgress(received, total)
                            }
                        }
                        out.fd.sync()
                    }
                }
                if (received == 0L) { fail("update file was empty", "EMPTY"); return }
                if (declared >= 0 && received != declared) { fail("download ended early", "INCOMPLETE"); return }
                if (expectedSize != null && received != expectedSize) { fail("update size does not match the release", "SIZE_MISMATCH"); return }
                emitProgress(received, total.takeIf { it >= 0 } ?: received)
                val actual = toHex(digest.digest())
                if (actual != expectedSha) { fail("update file failed the SHA-256 check", "HASH_MISMATCH"); return }
                if (!part.renameTo(apk)) { fail("could not store the update file", "IO_ERROR"); return }
                sidecar.writeText(actual)
                call.resolve(JSObject().apply {
                    put("size", received)
                    put("sha256", actual)
                    put("host", finalUrl.host)
                })
            } finally {
                conn.disconnect()
            }
        } catch (e: IOException) {
            if (cancelRequested.get()) fail("download cancelled", "CANCELLED", e) else fail("download failed", "NETWORK_ERROR", e)
        } catch (e: Exception) {
            fail("download failed", "IO_ERROR", e)
        }
    }

    /** GET with manual redirect handling so every hop is re-validated. Returns null on refusal/cancel. */
    private fun openFollowingRedirects(start: URL): Pair<HttpURLConnection, URL>? {
        var url = start
        for (hop in 0..UpdateUrlPolicy.MAX_REDIRECTS) {
            if (cancelRequested.get()) return null
            val conn = url.openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.connectTimeout = TIMEOUT_MS
            conn.readTimeout = TIMEOUT_MS
            conn.requestMethod = "GET"
            conn.setRequestProperty("Accept", "application/octet-stream")
            // Identity encoding keeps Content-Length equal to the real byte count.
            conn.setRequestProperty("Accept-Encoding", "identity")
            conn.setRequestProperty("User-Agent", "Chess Instinct-Updater")
            activeConnection = conn
            val code = conn.responseCode
            when (code) {
                HttpURLConnection.HTTP_OK -> return Pair(conn, url)
                301, 302, 303, 307, 308 -> {
                    val location = conn.getHeaderField("Location")
                    conn.disconnect()
                    if (location == null) return null
                    url = UpdateUrlPolicy.resolveRedirect(url, location) ?: return null
                }
                else -> { conn.disconnect(); return null }
            }
        }
        return null
    }

    @PluginMethod
    fun cancelDownload(call: PluginCall) {
        cancelRequested.set(true)
        // Disconnect off the main thread; the reading thread then fails with an IOException and reports CANCELLED.
        val conn = activeConnection
        if (conn != null) Thread { try { conn.disconnect() } catch (_: Exception) { } }.start()
        call.resolve()
    }

    private fun emitProgress(received: Long, total: Long) {
        notifyListeners("downloadProgress", JSObject().apply {
            put("received", received)
            put("total", total)
        })
    }

    // ---- install -------------------------------------------------------------------------------------

    @PluginMethod
    fun install(call: PluginCall) {
        if (downloading.get()) { call.reject("a download is still running", "BUSY"); return }
        if (!context.packageManager.canRequestPackageInstalls()) {
            call.reject("installing from this app is not allowed yet", "INSTALL_NOT_ALLOWED")
            return
        }
        executor.execute { runInstall(call) }
    }

    private fun runInstall(call: PluginCall) {
        val dir = updatesDir()
        val apk = File(dir, APK_NAME)
        val sidecar = File(dir, SHA_NAME)
        try {
            if (!apk.isFile || !sidecar.isFile) { call.reject("no verified update file", "NO_FILE"); return }
            // Re-hash: the file must still be exactly what download() verified.
            val verified = sidecar.readText().trim()
            val actual = sha256Of(apk)
            if (actual != verified) {
                apk.delete(); sidecar.delete()
                call.reject("update file changed after verification", "HASH_MISMATCH")
                return
            }
            // Cheap sanity checks before the installer is involved (Android still enforces the signature).
            val pm = context.packageManager
            val archive = pm.getPackageArchiveInfo(apk.absolutePath, 0)
            if (archive == null || archive.packageName != context.packageName) {
                call.reject("update file is not this app", "WRONG_PACKAGE")
                return
            }
            val installed = pm.getPackageInfo(context.packageName, 0)
            if (PackageInfoCompat.getLongVersionCode(archive) <= PackageInfoCompat.getLongVersionCode(installed)) {
                call.reject("update file is not newer than the installed app", "NOT_NEWER")
                return
            }

            val installer = pm.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
            params.setAppPackageName(context.packageName)
            params.setSize(apk.length())
            val sessionId = installer.createSession(params)
            var committed = false
            try {
                installer.openSession(sessionId).use { session ->
                    FileInputStream(apk).use { input ->
                        session.openWrite("app-update.apk", 0, apk.length()).use { out ->
                            input.copyTo(out)
                            session.fsync(out)
                        }
                    }
                    val resultIntent = Intent(ACTION_INSTALL_RESULT).setPackage(context.packageName)
                    // Mutable on purpose: PackageInstaller adds status extras. Explicit (package set) so it is safe.
                    val flags = android.app.PendingIntent.FLAG_UPDATE_CURRENT or
                        (if (Build.VERSION.SDK_INT >= 31) android.app.PendingIntent.FLAG_MUTABLE else 0)
                    val pending = android.app.PendingIntent.getBroadcast(context, sessionId, resultIntent, flags)
                    session.commit(pending.intentSender)
                    committed = true
                }
            } finally {
                if (!committed) try { installer.abandonSession(sessionId) } catch (_: Exception) { }
            }
            call.resolve(JSObject().apply { put("started", true); put("sessionId", sessionId) })
        } catch (e: SecurityException) {
            call.reject("Android refused the install request", "INSTALL_REFUSED", e)
        } catch (e: IOException) {
            call.reject("could not hand the update to Android", "IO_ERROR", e)
        } catch (e: Exception) {
            call.reject("could not start the install", "INSTALL_FAILED", e)
        }
    }

    private fun handleInstallResult(ctx: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val confirm: Intent? = if (Build.VERSION.SDK_INT >= 33) {
                intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            } else {
                @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_INTENT)
            }
            if (confirm != null) {
                try {
                    ctx.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                } catch (e: Exception) {
                    emitInstallResult("failure", status, "could not show the Android install screen")
                    return
                }
            }
            emitInstallResult("pending_user_action", status, message)
            return
        }
        emitInstallResult(statusName(status), status, message)
    }

    private fun statusName(status: Int): String = when (status) {
        PackageInstaller.STATUS_SUCCESS -> "success"
        PackageInstaller.STATUS_FAILURE_ABORTED -> "aborted"           // user tapped Cancel
        PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> "incompatible" // includes "signed with a different key"
        PackageInstaller.STATUS_FAILURE_CONFLICT -> "conflict"
        PackageInstaller.STATUS_FAILURE_STORAGE -> "storage"
        PackageInstaller.STATUS_FAILURE_INVALID -> "invalid"
        PackageInstaller.STATUS_FAILURE_BLOCKED -> "blocked"
        else -> "failure"
    }

    private fun emitInstallResult(name: String, code: Int, message: String) {
        notifyListeners("installResult", JSObject().apply {
            put("status", name)
            put("code", code)
            put("message", message)
        })
    }

    // ---- helpers -------------------------------------------------------------------------------------

    private fun updatesDir(): File = File(context.cacheDir, "updates")

    private fun sha256Of(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        return toHex(digest.digest())
    }

    private fun toHex(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) sb.append(String.format("%02x", b.toInt() and 0xff))
        return sb.toString()
    }

    companion object {
        private const val ACTION_INSTALL_RESULT = "org.grandmasterforge.app.update.INSTALL_RESULT"
        private const val APK_NAME = "app-update.apk"
        private const val PART_NAME = "app-update.apk.part"
        private const val SHA_NAME = "app-update.sha256"
        private const val MAX_BYTES = 400L * 1024 * 1024
        private const val TIMEOUT_MS = 30_000
        private const val PROGRESS_INTERVAL_MS = 250L
    }
}
