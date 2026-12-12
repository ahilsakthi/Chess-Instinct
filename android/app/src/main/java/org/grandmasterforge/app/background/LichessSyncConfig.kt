package org.grandmasterforge.app.background

import android.content.Context
import android.content.SharedPreferences
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Settings + state for the daily Lichess import (FR-LICH-02), stored in gmf_lichess_sync.xml
 * (excluded from Android backup). Contains NO secrets: the worker reads the OAuth token from
 * SecureStore under [tokenKey] at run time.
 */
class LichessSyncConfig private constructor(private val prefs: SharedPreferences) {
    var enabled: Boolean
        get() = prefs.getBoolean("enabled", false)
        set(v) { prefs.edit().putBoolean("enabled", v).apply() }
    var username: String?
        get() = prefs.getString("username", null)
        set(v) { prefs.edit().putString("username", v).apply() }
    /** Lichess "since" cursor (ms epoch, game creation time). */
    var sinceMs: Long
        get() = prefs.getLong("sinceMs", 0L)
        set(v) { prefs.edit().putLong("sinceMs", v).apply() }
    var tokenKey: String?
        get() = prefs.getString("tokenKey", null)
        set(v) { prefs.edit().putString("tokenKey", v).apply() }
    var boundaryCount: Int
        get() = prefs.getInt("boundaryCount", 0)
        set(v) { prefs.edit().putInt("boundaryCount", v.coerceIn(0, 1000)).apply() }
    var requireUnmetered: Boolean
        get() = prefs.getBoolean("requireUnmetered", true)
        set(v) { prefs.edit().putBoolean("requireUnmetered", v).apply() }
    var lastRunAt: Long
        get() = prefs.getLong("lastRunAt", 0L)
        set(v) { prefs.edit().putLong("lastRunAt", v).apply() }
    var lastResult: String?
        get() = prefs.getString("lastResult", null)
        set(v) { prefs.edit().putString("lastResult", v).apply() }
    var lastGameCount: Int
        get() = prefs.getInt("lastGameCount", 0)
        set(v) { prefs.edit().putInt("lastGameCount", v).apply() }

    fun clearAll() {
        prefs.edit().clear().commit()
    }

    companion object {
        const val PREFS = "gmf_lichess_sync"
        const val PERIODIC_WORK = "gmf-lichess-sync"
        const val ONE_TIME_WORK = "gmf-lichess-sync-now"
        const val STAGING_DIR = "lichess_staging"
        val USERNAME = Regex("^[A-Za-z0-9_-]{2,30}$")
        val STAGED_NAME = Regex("^games-\\d{13}\\.ndjson$")

        fun load(context: Context) =
            LichessSyncConfig(context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE))

        fun stagingDir(context: Context): File = File(context.filesDir, STAGING_DIR).apply { mkdirs() }

        private fun constraints(cfg: LichessSyncConfig) = Constraints.Builder()
            // "Unmetered preferred": by default the daily job waits for Wi-Fi/unmetered; imports on every
            // app open (JS side) still cover players who are only on mobile data.
            .setRequiredNetworkType(if (cfg.requireUnmetered) NetworkType.UNMETERED else NetworkType.CONNECTED)
            .setRequiresBatteryNotLow(true)
            .build()

        /** (Re)schedules or cancels the inexact ~24 h job according to the saved config. */
        fun applySchedule(context: Context) {
            val cfg = load(context)
            val wm = WorkManager.getInstance(context)
            if (!cfg.enabled || cfg.username.isNullOrBlank()) {
                wm.cancelUniqueWork(PERIODIC_WORK)
                return
            }
            val req = PeriodicWorkRequest.Builder(LichessSyncWorker::class.java, 24, TimeUnit.HOURS, 6, TimeUnit.HOURS)
                .setConstraints(constraints(cfg))
                // Lichess asks clients to wait at least a full minute after HTTP 429 (BRD 5.2).
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 2, TimeUnit.MINUTES)
                .build()
            wm.enqueueUniquePeriodicWork(PERIODIC_WORK, ExistingPeriodicWorkPolicy.UPDATE, req)
        }

        fun runOnce(context: Context) {
            val cfg = load(context)
            val req = OneTimeWorkRequest.Builder(LichessSyncWorker::class.java)
                .setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
                )
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 2, TimeUnit.MINUTES)
                .build()
            if (cfg.enabled) WorkManager.getInstance(context).enqueueUniqueWork(ONE_TIME_WORK, ExistingWorkPolicy.KEEP, req)
        }
    }
}
