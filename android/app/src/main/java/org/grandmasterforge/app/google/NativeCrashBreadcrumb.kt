package org.grandmasterforge.app.google

import android.content.Context
import org.grandmasterforge.app.BuildConfig
import org.grandmasterforge.app.secure.SecureStore
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

/** Only a fixed error category is retained. Exception messages, stacks, paths and user data are never copied. */
object NativeCrashBreadcrumb {
    private const val KEY = "native_crash_breadcrumb"
    @Volatile private var installed = false
    @Synchronized fun install(context: Context) {
        if (installed) return
        installed = true
        val app = context.applicationContext
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                SecureStore.set(app, KEY, JSONObject().apply {
                    put("id", "native-" + UUID.randomUUID().toString())
                    put("time", Instant.now().toString())
                    put("build", BuildConfig.VERSION_NAME)
                    put("message", messageFor(error))
                }.toString())
            } catch (_: Throwable) { /* crashing must always reach the existing Android handler */ }
            if (previous != null) previous.uncaughtException(thread, error)
            else { android.os.Process.killProcess(android.os.Process.myPid()); kotlin.system.exitProcess(10) }
        }
    }
    @Synchronized fun consume(context: Context): JSONObject? {
        val raw = SecureStore.get(context, KEY) ?: return null
        val result = try { JSONObject(raw) } catch (_: Exception) { null }
        SecureStore.remove(context, KEY)
        return result
    }
    fun messageFor(error: Throwable): String = "Native process stopped (" + when (error) {
        is OutOfMemoryError -> "memory"
        is SecurityException -> "permission"
        is java.io.IOException -> "io"
        is RuntimeException -> "runtime"
        else -> "other"
    } + ")"
}
