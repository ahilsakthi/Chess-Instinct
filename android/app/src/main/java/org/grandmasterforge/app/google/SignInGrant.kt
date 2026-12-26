package org.grandmasterforge.app.google

/** Reuse only the sign-in grant for the first burst of Drive calls. Never extend its lifetime. */
internal class SignInGrant(private val now: () -> Long, private val generation: () -> Int) {
    companion object {
        // Cover the first restore only. Subsequent requests use Play services again.
        const val WINDOW_MS = 60_000L
    }

    class Profile(val subject: String, val email: String)
    private class Grant(val attempt: Int, val profile: Profile, val token: String, val issued: Long)
    private var grant: Grant? = null

    @Synchronized fun remember(attempt: Int, subject: String, token: String, email: String = "") {
        if (generation() == attempt && subject.isNotBlank() && token.isNotBlank()) {
            grant = Grant(attempt, Profile(subject, email), token, now())
        }
    }

    private fun current(attempt: Int): Grant? {
        val current = grant ?: return null
        if (generation() != current.attempt || now() - current.issued !in 0L until WINDOW_MS) {
            grant = null
            return null
        }
        return current.takeIf { attempt == current.attempt }
    }

    @Synchronized fun get(attempt: Int, subject: String): String? =
        current(attempt)?.takeIf { subject == it.profile.subject }?.token

    @Synchronized fun profile(attempt: Int): Profile? =
        current(attempt)?.profile?.takeIf { it.email.isNotBlank() }

    @Synchronized fun clear(attempt: Int? = null) {
        if (attempt == null || grant?.attempt == attempt) grant = null
    }
}
