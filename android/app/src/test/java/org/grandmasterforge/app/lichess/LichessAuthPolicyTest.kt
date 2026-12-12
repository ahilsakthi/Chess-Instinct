package org.grandmasterforge.app.lichess

import org.junit.Assert.*
import org.junit.Test

class LichessAuthPolicyTest {
    @Test fun expiryFailsClosedAndExplicitPermanentTokensWork() {
        assertFalse(LichessAuthPolicy.usable(null, 100))
        assertFalse(LichessAuthPolicy.usable("broken", 100))
        assertFalse(LichessAuthPolicy.usable("100", 100))
        assertTrue(LichessAuthPolicy.usable("101", 100))
        assertTrue(LichessAuthPolicy.usable("NO_EXPIRY", 100))
    }
    @Test fun unsetCursorIsOmittedAndExistingCursorIsInclusive() {
        assertFalse(LichessAuthPolicy.gamesQuery(0, 300).contains("since="))
        assertTrue(LichessAuthPolicy.gamesQuery(42, 300).startsWith("since=42&"))
        assertFalse(LichessAuthPolicy.gamesQuery(42, 300).contains("evals="))
    }
}
