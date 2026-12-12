package org.grandmasterforge.app.device

import org.junit.Assert.*
import org.junit.Test

class BoardFeedbackPolicyTest {
    @Test fun `all board events have distinct supported cues and unknown input is rejected`() {
        val cues = listOf("move", "capture", "check", "end", "low-clock").map { BoardFeedbackPolicy.cue(it) }
        assertTrue(cues.all { it != null })
        assertEquals(5, cues.toSet().size)
        assertNull(BoardFeedbackPolicy.cue("unexpected"))
        assertNull(BoardFeedbackPolicy.cue(null))
    }

    @Test fun `background detached and unfocused views cannot vibrate`() {
        assertTrue(BoardFeedbackPolicy.mayPlay(true, true, true))
        assertFalse(BoardFeedbackPolicy.mayPlay(false, true, true))
        assertFalse(BoardFeedbackPolicy.mayPlay(true, false, true))
        assertFalse(BoardFeedbackPolicy.mayPlay(true, true, false))
    }
}
