package org.grandmasterforge.app.google

import org.junit.Assert.*
import org.junit.Test

class GooglePolicyTest {
    @Test fun publicCertificateWarmupIsDeferredAndFailureDoesNotBlockRetry() {
        val tasks = mutableListOf<Runnable>()
        val executor = java.util.concurrent.Executor { tasks.add(it) }
        var attempts = 0
        GoogleIdTokenVerifier.prefetch(executor) {
            attempts++
            throw java.net.SocketTimeoutException()
        }
        assertEquals(0, attempts)
        tasks.single().run()
        GoogleIdTokenVerifier.prefetch(executor) { attempts++ }
        tasks.last().run()
        assertEquals(2, attempts)
        GoogleIdTokenVerifier.prefetch(java.util.concurrent.Executor {
            throw java.util.concurrent.RejectedExecutionException()
        }) { fail("No fetch after shutdown") }
    }

    @Test fun onlyMissingCredentialsCanOpenAnAlternateGooglePicker() {
        assertTrue(needsGooglePicker(androidx.credentials.exceptions.NoCredentialException("missing")))
        assertFalse(needsGooglePicker(androidx.credentials.exceptions.NoCredentialException("Developer console is not set up correctly")))
        assertFalse(needsGooglePicker(androidx.credentials.exceptions.GetCredentialCancellationException("cancelled")))
        assertFalse(needsGooglePicker(androidx.credentials.exceptions.GetCredentialInterruptedException("interrupted")))
        assertFalse(needsGooglePicker(androidx.credentials.exceptions.GetCredentialUnknownException("unknown")))
    }
    @Test fun credentialErrorsAreDistinctAndDoNotExposeProviderText() {
        val errors = listOf(
            androidx.credentials.exceptions.GetCredentialCancellationException("private"),
            androidx.credentials.exceptions.NoCredentialException("private"),
            androidx.credentials.exceptions.GetCredentialInterruptedException("private"),
            androidx.credentials.exceptions.GetCredentialUnsupportedException("private"),
            androidx.credentials.exceptions.GetCredentialUnknownException("private"),
            androidx.credentials.exceptions.GetCredentialCancellationException("10: Developer console is not set up correctly private")
        ).map { credentialFailure(it) }
        assertTrue(errors.none { it.first.contains("private") })
        assertEquals(listOf("GOOGLE_CANCELLED", "GOOGLE_NO_ACCOUNT", "GOOGLE_INTERRUPTED",
            "GOOGLE_PROVIDER_UNAVAILABLE", "GOOGLE_SIGN_IN_FAILED", "GOOGLE_CLIENT_CONFIGURATION"), errors.map { it.second })
    }
    @Test fun onlyGoogleDataPathsCanReceiveCredentials() {
        assertNotNull(GoogleUrlPolicy.parseAllowed("https://www.googleapis.com/drive/v3/files?q=x"))
        assertNotNull(GoogleUrlPolicy.parseAllowed("https://www.googleapis.com/upload/drive/v3/files/id?uploadType=media"))
        assertNotNull(GoogleUrlPolicy.parseAllowed("https://sheets.googleapis.com/v4/spreadsheets/id:batchUpdate"))
        for (url in listOf("http://www.googleapis.com/drive/v3/files", "https://www.googleapis.com.evil/drive/v3/files", "https://www.googleapis.com@evil/drive/v3/files", "https://www.googleapis.com:444/drive/v3/files", "https://www.googleapis.com/gmail/v1/users/me", "https://www.googleapis.com/drive/v3/files/../permissions", "https://sheets.googleapis.com/v4/spreadsheets/id%2f..%2fsecret")) assertNull(url, GoogleUrlPolicy.parseAllowed(url))
        assertNull(GoogleUrlPolicy.resolveRedirect(java.net.URL("https://www.googleapis.com/drive/v3/files/id"), "https://evil.example/steal"))
    }
    @Test fun claimsRequireMatchingIssuerAudienceNonceAndExpiry() {
        fun claims(issuer: String = "https://accounts.google.com", audience: String = "client", subject: String = "stable", nonce: String = "nonce", expiry: Long = 2000, issued: Long = 900) = GoogleTokenClaims(issuer, listOf(audience), subject, nonce, expiry, issued)
        assertEquals("stable", GoogleTokenPolicy.validate(claims(), "client", "nonce", 1000))
        for (bad in listOf(claims(issuer="https://evil.example"), claims(audience="other"), claims(subject=""), claims(nonce="replayed"), claims(expiry=999), claims(issued=2000))) {
            try { GoogleTokenPolicy.validate(bad, "client", "nonce", 1000); fail("accepted invalid claims") } catch (_: IllegalArgumentException) { }
        }
    }
    @Test fun verifiesSignaturesAndRejectsTampering() {
        val pair = java.security.KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
        val input = "header.payload"
        val signature = java.security.Signature.getInstance("SHA256withRSA").run { initSign(pair.private); update(input.toByteArray(java.nio.charset.StandardCharsets.US_ASCII)); sign() }
        val encoded = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(signature)
        assertTrue(GoogleJwtSignature.verify(input, encoded, pair.public))
        assertFalse(GoogleJwtSignature.verify("header.other", encoded, pair.public))
    }
}
