package org.grandmasterforge.app.background

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.net.Uri
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import org.grandmasterforge.app.MainActivity
import org.grandmasterforge.app.R

/**
 * Foreground service for long jobs: deep post-game analysis, Novelty Lab, dossiers (FR-COACH-09, BRD 6.2).
 *
 * The work itself runs in the app (JS orchestration + native Stockfish process); this service keeps the
 * process at foreground priority while the player leaves the app, holds a partial wake lock, and shows a
 * progress notification with a Cancel action. JS drives it through AnalysisServicePlugin:
 * start -> update(progress) ... -> stop. Cancel taps are forwarded to JS as "cancelRequested".
 *
 * Type dataSync: on Android 15+ the system limits dataSync services to ~6 h per 24 h and then calls
 * onTimeout(); we stop immediately and tell JS ("timeout"), which resumes the job on next app open.
 */
class AnalysisService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private var title: String = ""
    private var text: String = ""
    private var progress: Int = 0
    private var total: Int = 0
    private val notificationState = AnalysisNotificationState()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        title = getString(R.string.analysis_default_title)
        ensureChannel(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_CANCEL -> {
                if (instance == null) {
                    // Stale notification action after the job ended: nothing to cancel.
                    stopSelf()
                    return START_NOT_STICKY
                }
                val jobId = intent.getStringExtra(EXTRA_JOB_ID)
                if (!notificationState.cancel(jobId)) return START_NOT_STICKY
                val l = listener
                if (l == null) {
                    stopNow()
                } else {
                    notifyNow(force = true)
                    l.onCancelRequested(jobId!!)
                }
            }
            ACTION_START -> {
                // ACTION_START (via startForegroundService): must call startForeground promptly.
                val jobId = intent.getStringExtra(EXTRA_JOB_ID)
                if (jobId.isNullOrBlank()) {
                    if (instance == null) stopSelf()
                    return START_NOT_STICKY
                }
                resetOwner(jobId, intent.getStringExtra(EXTRA_TITLE), intent.getStringExtra(EXTRA_TEXT),
                    intent.getIntExtra(EXTRA_PROGRESS, 0), intent.getIntExtra(EXTRA_TOTAL, 0))
                ServiceCompat.startForeground(
                    this,
                    NOTIFICATION_ID,
                    buildNotification(),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
                instance = this
                acquireWakeLock()
            }
            else -> if (instance == null) stopSelf()
        }
        // Not sticky: if the system kills us, JS restarts the job on the next app open.
        return START_NOT_STICKY
    }

    /** Main thread only: keep the existing foreground service alive during job handover. */
    fun handover(jobId: String, newTitle: String?, newText: String?, newProgress: Int, newTotal: Int): Boolean {
        if (instance !== this) return false
        resetOwner(jobId, newTitle, newText, newProgress, newTotal)
        acquireWakeLock()
        notifyNow(force = true)
        return true
    }

    private fun resetOwner(jobId: String, newTitle: String?, newText: String?, newProgress: Int, newTotal: Int) {
        synchronized(this) {
            notificationState.start(jobId)
            title = newTitle ?: getString(R.string.analysis_default_title)
            text = newText ?: ""
            progress = newProgress
            total = newTotal
        }
    }

    /** Called by the plugin (any thread). Notification updates are throttled to ~2/s. */
    fun update(jobId: String?, newTitle: String?, newText: String?, newProgress: Int?, newTotal: Int?) {
        synchronized(this) {
            if (!notificationState.matches(jobId)) return
            newTitle?.let { title = it }
            newText?.let { text = it }
            newProgress?.let { progress = it }
            newTotal?.let { total = it }
        }
        acquireWakeLock()
        notifyNow(force = false)
    }

    fun stopNow() {
        instance = null
        releaseWakeLock()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        listener?.onTimeout()
        stopNow()
    }

    override fun onDestroy() {
        instance = null
        releaseWakeLock()
        super.onDestroy()
    }

    private fun notifyNow(force: Boolean) {
        val now = SystemClock.elapsedRealtime()
        if (!notificationState.shouldNotify(now, force)) return
        val nm = NotificationManagerCompat.from(this)
        if (nm.areNotificationsEnabled()) {
            try {
                nm.notify(NOTIFICATION_ID, buildNotification())
            } catch (_: SecurityException) {
                // POST_NOTIFICATIONS revoked: the service keeps running without a visible update.
            }
        }
    }

    private fun buildNotification() = synchronized(this) {
        val openApp = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val cancel = PendingIntent.getService(
            this, 1,
            Intent(this, AnalysisService::class.java).setAction(ACTION_CANCEL)
                .setData(Uri.Builder().scheme("chess-boy-job").authority("analysis")
                    .appendPath(notificationState.jobId ?: "").build())
                .putExtra(EXTRA_JOB_ID, notificationState.jobId),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val b = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle(title)
            .setContentText(if (notificationState.cancelling) getString(R.string.analysis_cancelling) else text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(openApp)
            .setProgress(if (total > 0) total else 0, if (total > 0) progress.coerceIn(0, total) else 0, total <= 0)
        if (!notificationState.cancelling) b.addAction(0, getString(R.string.analysis_cancel), cancel)
        b.build()
    }

    private fun acquireWakeLock() {
        val wl = wakeLock ?: (getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Chess Instinct:analysis")
            .also {
                it.setReferenceCounted(false)
                wakeLock = it
            }
        // Re-acquiring a non-reference-counted lock just extends the timeout; it can never leak past it.
        wl.acquire(WAKE_LOCK_TIMEOUT_MS)
    }

    private fun releaseWakeLock() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
    }

    interface Listener {
        fun onCancelRequested(jobId: String)
        fun onTimeout()
    }

    companion object {
        const val ACTION_START = "org.grandmasterforge.app.analysis.START"
        const val ACTION_CANCEL = "org.grandmasterforge.app.analysis.CANCEL"
        const val EXTRA_TITLE = "title"
        const val EXTRA_TEXT = "text"
        const val EXTRA_PROGRESS = "progress"
        const val EXTRA_TOTAL = "total"
        const val EXTRA_JOB_ID = "jobId"
        const val CHANNEL_ID = "gmf_analysis"
        const val NOTIFICATION_ID = 4101
        private const val WAKE_LOCK_TIMEOUT_MS = 30 * 60 * 1000L

        @Volatile
        var instance: AnalysisService? = null
            private set

        @Volatile
        var listener: Listener? = null

        fun ensureChannel(context: Context) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                val ch = NotificationChannel(
                    CHANNEL_ID,
                    context.getString(R.string.analysis_channel_name),
                    NotificationManager.IMPORTANCE_LOW,
                )
                ch.description = context.getString(R.string.analysis_channel_description)
                ch.setShowBadge(false)
                nm.createNotificationChannel(ch)
            }
        }
    }
}
