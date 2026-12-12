package org.grandmasterforge.app.background

import org.junit.Assert.*
import org.junit.Test

class AnalysisNotificationStateTest {
    @Test fun `a live service handover never requests another foreground start in the background`() {
        val state = AnalysisNotificationState()
        var alive = false
        var backgrounded = false
        var starts = 0
        fun start(id: String) = startAnalysisNotification(
            handover = { if (alive) { state.start(id); true } else false },
            start = {
                starts++
                check(!backgrounded) { "FGS_NOT_ALLOWED" }
                alive = true
                state.start(id)
            },
        )
        start("A")
        state.cancel("A")
        backgrounded = true
        start("B")
        assertEquals(1, starts)
        assertEquals("B", state.jobId)
        assertFalse(state.cancelling)
        assertFalse(state.cancel("A"))
    }

    @Test(expected = IllegalStateException::class)
    fun `a refused first start is reported rather than claiming a handover`() {
        startAnalysisNotification(handover = { false }, start = { error("FGS_NOT_ALLOWED") })
    }
    @Test fun `handover resets cancellation and old action cannot cancel successor`() {
        val state = AnalysisNotificationState()
        state.start("A")
        assertTrue(state.cancel("A"))
        assertFalse(state.cancel("A"))
        state.start("B")
        assertFalse(state.cancelling)
        assertFalse(state.cancel("A"))
        assertFalse(state.cancel(null))
        assertFalse(state.matches("A"))
        assertTrue(state.cancel("B"))
    }

    @Test fun `handover cannot inherit the old notification throttle`() {
        val state = AnalysisNotificationState()
        state.start("A")
        assertTrue(state.shouldNotify(1000, false))
        assertFalse(state.shouldNotify(1001, false))
        assertTrue(state.shouldNotify(1002, true))
        state.start("B")
        assertTrue(state.shouldNotify(1003, false))
        assertFalse(state.shouldNotify(1004, false))
        assertTrue(state.shouldNotify(1503, false))
    }

    @Test fun `an unstarted notification has no cancellable owner`() {
        val state = AnalysisNotificationState()
        assertFalse(state.matches(null))
        assertFalse(state.cancel("A"))
        assertFalse(state.cancelling)
    }
}
