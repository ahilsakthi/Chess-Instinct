package org.grandmasterforge.app.lichess

/** Token expiry metadata is stored beside the token in Keystore-backed SecureStore, never in a backup. */
object LichessAuthPolicy {
    const val EXPIRY_KEY = "lichess_token_expiry"
    const val NO_EXPIRY = "NO_EXPIRY"
    fun usable(expiry: String?, nowMs: Long): Boolean = expiry == NO_EXPIRY || (expiry?.toLongOrNull()?.let { it > nowMs } == true)
    fun gamesQuery(sinceMs: Long, limit: Int): String =
        (if (sinceMs > 0) "since=$sinceMs&" else "") + "max=$limit&clocks=true&opening=true&sort=dateAsc"
}
