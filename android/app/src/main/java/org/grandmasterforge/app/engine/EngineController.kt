package org.grandmasterforge.app.engine

import android.content.Context
import android.os.Build
import android.util.Log
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

// A native bridge can load ARM libraries on x86, but the engine launches as a
// separate executable. Avoid a crash/restart loop on translated Android images.
internal fun needsPortableEngine(primaryAbi: String?, libraryArch: String?): Boolean =
    primaryAbi in setOf("x86", "x86_64") && libraryArch in setOf("arm", "arm64")

/**
 * Shared engine lifecycle for StockfishPlugin and Lc0Plugin: locate the executable in
 * nativeLibraryDir, start it, forward output, and restart it after a crash.
 *
 * Crash policy: up to [MAX_CRASHES_PER_WINDOW] automatic restarts per [CRASH_WINDOW_MS]. Every crash
 * is reported to JS ("exit" with crashed=true) so the engine bridge can switch to the WASM fallback
 * from the exact FEN (BRD 6.1 item 5); "restarted" tells JS the native engine is usable again
 * (UCI state is fresh, so JS must re-send "uci" and its options).
 */
class EngineController(
    private val context: Context,
    private val tag: String,
    private val libName: String,
    private val emit: (event: String, data: JSObject) -> Unit,
) {
    // Crash restarts (ProcessBuilder.start) must not run on the main thread (build guide M-10).
    private val restartExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "$tag-restart").apply { isDaemon = true }
    }
    private val crashTimes = ArrayDeque<Long>()
    @Volatile private var host: UciProcessHost? = null
    @Volatile private var shutDown = false
    private var extraArgs: List<String> = emptyList()

    val binary: File
        get() = File(context.applicationInfo.nativeLibraryDir, libName)

    val isRunning: Boolean
        get() = host?.isRunning == true

    fun availability(): JSObject {
        val f = binary
        val translated = needsPortableEngine(Build.SUPPORTED_ABIS.firstOrNull(), f.parentFile?.name)
        val ok = !translated && f.isFile && f.canExecute()
        return JSObject().apply {
            put("available", ok)
            put("abi", Build.SUPPORTED_ABIS.firstOrNull() ?: "unknown")
            put("binary", libName)
            if (!ok) put("reason", if (translated) "translated-abi" else if (f.isFile) "not-executable" else "binary-missing")
        }
    }

    @Synchronized
    @Throws(IOException::class)
    fun start(args: List<String> = extraArgs) {
        if (isRunning) return
        extraArgs = args
        val h = UciProcessHost(tag, binary, context.filesDir, args, object : UciProcessHost.Listener {
            override fun onLines(lines: List<String>) {
                emit("output", JSObject().apply { put("lines", JSArray(lines)) })
            }

            override fun onExit(exitCode: Int, expected: Boolean) = handleExit(exitCode, expected)
        })
        h.start()
        host = h
    }

    fun send(commands: String) {
        val h = host ?: throw IllegalStateException("engine not running")
        h.send(commands)
    }

    fun sendIfRunning(command: String) {
        if (isRunning) host?.send(command)
    }

    @Synchronized
    fun quit() {
        host?.quit()
    }

    fun kill() {
        host?.kill()
    }

    @Synchronized
    fun shutdown() {
        shutDown = true
        restartExecutor.shutdownNow()
        host?.quit()
        host = null
    }

    private fun handleExit(exitCode: Int, expected: Boolean) {
        if (expected) {
            emit("exit", JSObject().apply {
                put("code", exitCode)
                put("crashed", false)
                put("willRestart", false)
            })
            return
        }
        val now = System.currentTimeMillis()
        val willRestart = synchronized(crashTimes) {
            crashTimes.addLast(now)
            while (crashTimes.isNotEmpty() && now - crashTimes.first() > CRASH_WINDOW_MS) crashTimes.removeFirst()
            crashTimes.size <= MAX_CRASHES_PER_WINDOW
        }
        Log.w(tag, "engine exited unexpectedly (code=$exitCode), restart=$willRestart")
        emit("exit", JSObject().apply {
            put("code", exitCode)
            put("crashed", true)
            put("willRestart", willRestart)
        })
        if (willRestart && !shutDown) {
            try {
                restartExecutor.schedule(Runnable {
                    if (shutDown) return@Runnable
                    try {
                        start(extraArgs) // @Synchronized
                        emit("restarted", JSObject())
                    } catch (e: IOException) {
                        Log.e(tag, "engine restart failed", e)
                        emit("exit", JSObject().apply {
                            put("code", -1)
                            put("crashed", true)
                            put("willRestart", false)
                        })
                    }
                }, RESTART_DELAY_MS, TimeUnit.MILLISECONDS)
            } catch (_: RejectedExecutionException) {
                // shutdown() raced with this crash: nothing to restart
            }
        }
    }

    companion object {
        private const val MAX_CRASHES_PER_WINDOW = 3
        private const val CRASH_WINDOW_MS = 60_000L
        private const val RESTART_DELAY_MS = 250L
    }
}
