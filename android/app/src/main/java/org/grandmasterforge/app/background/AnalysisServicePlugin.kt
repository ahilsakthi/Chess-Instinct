package org.grandmasterforge.app.background

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.grandmasterforge.app.numberInt

/**
 * JS control of [AnalysisService]: start/update/stop + notification permission (Android 13+).
 * Events: "cancelRequested" (player tapped Cancel), "timeout" (Android 15 dataSync time limit).
 */
@CapacitorPlugin(
    name = "AnalysisService",
    permissions = [Permission(alias = "notifications", strings = [Manifest.permission.POST_NOTIFICATIONS])],
)
class AnalysisServicePlugin : Plugin() {

    override fun load() {
        AnalysisService.ensureChannel(context)
        AnalysisService.listener = object : AnalysisService.Listener {
            override fun onCancelRequested(jobId: String) = notifyListeners("cancelRequested", JSObject().put("jobId", jobId), true)
            override fun onTimeout() = notifyListeners("timeout", JSObject(), true)
        }
    }

    @PluginMethod
    fun start(call: PluginCall) {
        val jobId = call.getString("jobId")
        if (jobId.isNullOrBlank()) {
            call.reject("analysis job identity is required", "JOB_REQUIRED")
            return
        }
        val intent = Intent(context, AnalysisService::class.java).setAction(AnalysisService.ACTION_START).apply {
            putExtra(AnalysisService.EXTRA_JOB_ID, jobId)
            call.getString("title")?.let { putExtra(AnalysisService.EXTRA_TITLE, it) }
            call.getString("text")?.let { putExtra(AnalysisService.EXTRA_TEXT, it) }
            putExtra(AnalysisService.EXTRA_PROGRESS, call.numberInt("progress") ?: 0)
            putExtra(AnalysisService.EXTRA_TOTAL, call.numberInt("total") ?: 0)
        }
        Handler(Looper.getMainLooper()).post {
            try {
                startAnalysisNotification(
                    handover = {
                        AnalysisService.instance?.handover(jobId, call.getString("title"), call.getString("text"),
                            call.numberInt("progress") ?: 0, call.numberInt("total") ?: 0) == true
                    },
                    start = { ContextCompat.startForegroundService(context, intent) },
                )
                call.resolve()
            } catch (e: IllegalStateException) {
                // A new foreground service may only be started while the app is visible.
                call.reject("cannot start background analysis now", "FGS_NOT_ALLOWED", e)
            } catch (e: SecurityException) {
                call.reject("foreground service not permitted", "FGS_NOT_ALLOWED", e)
            }
        }
    }

    @PluginMethod
    fun update(call: PluginCall) {
        val svc = AnalysisService.instance
        if (svc == null) {
            call.reject("analysis service is not running", "NOT_RUNNING")
            return
        }
        Handler(Looper.getMainLooper()).post {
            AnalysisService.instance?.update(call.getString("jobId"), call.getString("title"), call.getString("text"), call.numberInt("progress"), call.numberInt("total"))
            call.resolve()
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        Handler(Looper.getMainLooper()).post { AnalysisService.instance?.stopNow() }
        call.resolve()
    }

    @PluginMethod
    fun isRunning(call: PluginCall) {
        call.resolve(JSObject().apply { put("running", AnalysisService.instance != null) })
    }

    @PluginMethod
    fun checkNotificationPermission(call: PluginCall) {
        call.resolve(permissionResult())
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            getPermissionState("notifications") == PermissionState.GRANTED
        ) {
            call.resolve(permissionResult())
            return
        }
        requestPermissionForAlias("notifications", call, "notificationPermissionCallback")
    }

    @PermissionCallback
    fun notificationPermissionCallback(call: PluginCall) {
        call.resolve(permissionResult())
    }

    private fun permissionResult(): JSObject {
        val state = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            "granted"
        } else {
            getPermissionState("notifications")?.toString() ?: "prompt"
        }
        return JSObject().apply { put("notifications", state) }
    }

    override fun handleOnDestroy() {
        AnalysisService.listener = null
    }
}
