package org.grandmasterforge.app.google

import org.junit.Assert.*
import org.junit.Test

class SignInGrantTest {
    private var now = 0L
    private var generation = 1
    private val grant = SignInGrant({ now }, { generation })

    @Test fun restoreIdentityNeverOutlivesItsVerifiedGrant() {
        grant.remember(1, "a", "fake", "player@example.invalid")
        assertEquals("a", grant.profile(1)?.subject)
        assertEquals("player@example.invalid", grant.profile(1)?.email)
        assertNull(grant.profile(2))
        now = SignInGrant.WINDOW_MS
        assertNull(grant.profile(1))
        grant.remember(1, "a", "fake", "player@example.invalid")
        generation++
        assertNull(grant.profile(1))
        grant.remember(2, "b", "second", "other@example.invalid")
        grant.clear(2)
        assertNull(grant.profile(2))
    }

    @Test fun boundedReuseDoesNotExtendExpiry() {
        grant.remember(1, "a", "fake")
        now = SignInGrant.WINDOW_MS - 1
        assertEquals("fake", grant.get(1, "a"))
        now++
        assertNull(grant.get(1, "a"))
    }

    @Test fun subjectAndAttemptAreBothRequired() {
        grant.remember(1, "a", "fake")
        assertNull(grant.get(1, "b"))
        assertNull(grant.get(2, "a"))
        generation++
        assertNull(grant.get(1, "a"))
        grant.remember(2, "a", "new")
        grant.remember(1, "a", "stale")
        grant.clear(1)
        assertEquals("new", grant.get(2, "a"))
    }

    @Test fun unauthorizedResponseAndSignOutInvalidate() {
        grant.remember(1, "a", "fake")
        grant.clear(1)
        assertNull(grant.get(1, "a"))
        grant.remember(1, "a", "fake")
        grant.clear()
        assertNull(grant.get(1, "a"))
    }
}
