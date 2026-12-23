package org.grandmasterforge.app.google

/** Reuse only the sign-in grant for the first burst of Drive calls. Never extend its lifetime. */
internal class SignInGrant(private val now: () -> Long, private val generation: () -> Int) {
    companion object {
        // Cover the first restore only. Subsequent requests use Play services again.
        const val WINDOW_MS = 60_000L
    }

    private class Grant(val attempt: Int, val subject: String, val token: String, val issued: Long)
    private var grant: Grant? = null

    @Synchronized fun remember(attempt: Int, subject: String, token: String) {
        if (generation() == attempt && subject.isNotBlank() && token.isNotBlank()) {
            grant = Grant(attempt, subject, token, now())
        }
    }

    @Synchronized fun get(attempt: Int, subject: String): String? {
        val current = grant ?: return null
        if (generation() != current.attempt || now() - current.issued !in 0L until WINDOW_MS) {
            grant = null
            return null
        }
        return current.token.takeIf { attempt == current.attempt && subject == current.subject }
    }

    @Synchronized fun clear(attempt: Int? = null) {
        if (attempt == null || grant?.attempt == attempt) grant = null
    }
}
