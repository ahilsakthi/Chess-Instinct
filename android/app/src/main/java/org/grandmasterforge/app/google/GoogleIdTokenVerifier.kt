package org.grandmasterforge.app.google

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.KeyFactory
import java.security.PublicKey
import java.security.Signature
import java.security.spec.RSAPublicKeySpec
import java.util.Base64

object GoogleJwtSignature {
    fun verify(signingInput: String, encodedSignature: String, key: PublicKey): Boolean = try {
        Signature.getInstance("SHA256withRSA").run {
            initVerify(key)
            update(signingInput.toByteArray(StandardCharsets.US_ASCII))
            verify(Base64.getUrlDecoder().decode(encodedSignature))
        }
    } catch (_: Exception) { false }
}

/** Verify Google's JWT signature locally. No credential is sent to a token-info service or backend. */
object GoogleIdTokenVerifier {
    private const val CERTIFICATES = "https://www.googleapis.com/oauth2/v3/certs"
    private var cached: Map<String, PublicKey> = emptyMap()
    private var cacheUntil = 0L

    // Only public certificates are fetched while the account picker is open. Keep speculative
    // network waits short because verification shares the same synchronized cache.
    internal fun prefetch(executor: java.util.concurrent.Executor, fetch: () -> Unit = {
        keys(System.currentTimeMillis(), timeoutMs = 1_000)
    }) {
        try {
            executor.execute {
                try { fetch() }
                catch (_: Exception) { return@execute } // Verification retries with normal timeouts.
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            return // Plugin shutdown raced the picker.
        }
    }

    @Synchronized private fun keys(nowMs: Long, timeoutMs: Int = 20_000): Map<String, PublicKey> {
        if (nowMs < cacheUntil && cached.isNotEmpty()) return cached
        val connection = URL(CERTIFICATES).openConnection() as HttpURLConnection
        connection.instanceFollowRedirects = false
        connection.connectTimeout = timeoutMs
        connection.readTimeout = timeoutMs
        try {
            require(connection.responseCode == 200) { "Google sign-in keys are unavailable" }
            val output = ByteArrayOutputStream()
            connection.inputStream.use { input ->
                val buffer = ByteArray(8192)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    // Google's small public JWK set must not become an unbounded network allocation.
                    require(output.size() + count <= 256 * 1024) { "Google sign-in keys are too large" }
                    output.write(buffer, 0, count)
                }
            }
            val array = JSONObject(output.toString(StandardCharsets.UTF_8.name())).getJSONArray("keys")
            val result = mutableMapOf<String, PublicKey>()
            for (index in 0 until array.length()) {
                val key = array.getJSONObject(index)
                if (key.optString("kty") != "RSA" || key.optString("alg") != "RS256" || key.optString("use") != "sig") continue
                val modulus = BigInteger(1, Base64.getUrlDecoder().decode(key.getString("n")))
                val exponent = BigInteger(1, Base64.getUrlDecoder().decode(key.getString("e")))
                result[key.getString("kid")] = KeyFactory.getInstance("RSA").generatePublic(RSAPublicKeySpec(modulus, exponent))
            }
            require(result.isNotEmpty()) { "Google sign-in keys are unavailable" }
            val maxAge = Regex("(?:^|,)\\s*max-age=(\\d+)").find(connection.getHeaderField("Cache-Control") ?: "")?.groupValues?.get(1)?.toLongOrNull() ?: 0L
            cached = result
            cacheUntil = nowMs + maxAge.coerceIn(0L, 86_400L) * 1000 // Never retain an authentication key beyond its advertised freshness or one day.
            return result
        } finally { connection.disconnect() }
    }

    fun verify(token: String, clientId: String, nonce: String, nowMs: Long = System.currentTimeMillis()): JSONObject {
        require(token.length <= 32_768) { "Google sign-in token is invalid" }
        val parts = token.split('.')
        require(parts.size == 3) { "Google sign-in token is invalid" }
        val header = JSONObject(String(Base64.getUrlDecoder().decode(parts[0]), StandardCharsets.UTF_8))
        require(header.optString("alg") == "RS256") { "Google sign-in signature type is invalid" }
        var key = keys(nowMs)[header.optString("kid")]
        if (key == null) {
            synchronized(this) { cacheUntil = 0 }
            key = keys(nowMs)[header.optString("kid")]
        }
        require(key != null && GoogleJwtSignature.verify(parts[0] + "." + parts[1], parts[2], key)) { "Google sign-in signature is invalid" }
        val claims = JSONObject(String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8))
        val audience = if (claims.opt("aud") is String) listOf(claims.getString("aud")) else {
            val array = claims.getJSONArray("aud"); (0 until array.length()).map { array.getString(it) }
        }
        if (audience.size > 1) require(claims.optString("azp") == clientId) { "Google sign-in client did not match" }
        GoogleTokenPolicy.validate(GoogleTokenClaims(claims.getString("iss"), audience, claims.getString("sub"), claims.getString("nonce"), claims.getLong("exp"), claims.getLong("iat")), clientId, nonce, nowMs / 1000)
        require(claims.optBoolean("email_verified", false) && claims.optString("email").isNotBlank()) { "Google account email is not verified" }
        return claims
    }
}
