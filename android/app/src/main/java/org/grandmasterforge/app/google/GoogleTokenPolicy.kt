package org.grandmasterforge.app.google

data class GoogleTokenClaims(val issuer: String, val audience: List<String>, val subject: String, val nonce: String, val expiresAt: Long, val issuedAt: Long)

object GoogleTokenPolicy {
    fun validate(claims: GoogleTokenClaims, clientId: String, nonce: String, nowSeconds: Long): String {
        require(claims.issuer == "https://accounts.google.com" || claims.issuer == "accounts.google.com") { "Google token issuer did not match" }
        require(claims.audience.contains(clientId)) { "Google token audience did not match" }
        require(claims.subject.isNotBlank() && claims.subject.length <= 512) { "Google account ID is missing" }
        require(claims.nonce == nonce && nonce.isNotEmpty()) { "Google sign-in attempt did not match" }
        require(claims.expiresAt > nowSeconds && claims.issuedAt <= nowSeconds + 60 && claims.issuedAt > 0) { "Google sign-in has expired" }
        return claims.subject
    }
}
