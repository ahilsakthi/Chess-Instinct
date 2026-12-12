package org.grandmasterforge.app.background

/** A live foreground service can accept another owner while the app is backgrounded.
 * Asking Android to start it again may be refused even though that service is alive. */
internal fun startAnalysisNotification(handover: () -> Boolean, start: () -> Unit) {
    if (!handover()) start()
}

/** Per-owner notification state; old PendingIntents and queued updates are inert. */
internal class AnalysisNotificationState {
    var jobId: String? = null
        private set
    var cancelling: Boolean = false
        private set
    private var lastNotifyAt: Long? = null

    fun start(id: String) {
        require(id.isNotBlank())
        jobId = id
        cancelling = false
        lastNotifyAt = null
    }

    fun matches(id: String?): Boolean = id != null && id == jobId

    fun cancel(id: String?): Boolean {
        if (!matches(id) || cancelling) return false
        cancelling = true
        return true
    }

    fun shouldNotify(now: Long, force: Boolean): Boolean {
        val previous = lastNotifyAt
        if (!force && previous != null && now - previous < 500L) return false
        lastNotifyAt = now
        return true
    }
}
