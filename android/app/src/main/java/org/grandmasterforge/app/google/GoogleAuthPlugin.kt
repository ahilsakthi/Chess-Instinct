package org.grandmasterforge.app.google

import android.accounts.Account
import android.app.Activity
import android.os.CancellationSignal
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import androidx.credentials.CredentialManagerCallback
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetCredentialResponse
import androidx.credentials.exceptions.ClearCredentialException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialInterruptedException
import androidx.credentials.exceptions.GetCredentialProviderConfigurationException
import androidx.credentials.exceptions.GetCredentialUnsupportedException
import androidx.credentials.exceptions.NoCredentialException
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.ClearTokenRequest
import com.google.android.gms.auth.api.identity.GetSignInIntentRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Tasks
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import org.grandmasterforge.app.secure.SecureStore
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.zip.GZIPInputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.SecureRandom
import java.util.Base64
import java.util.Collections
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** Credentials stay native. JS receives only profile data and API responses. */
@CapacitorPlugin(name = "GoogleAuth")
class GoogleAuthPlugin : Plugin() {
    @PluginMethod
    fun consumeCrash(call: PluginCall) {
        val crash = NativeCrashBreadcrumb.consume(context)
        call.resolve(JSObject().apply { put("crash", crash ?: JSONObject.NULL) })
    }
    private val executor = Executors.newFixedThreadPool(2)
    private val signingIn = AtomicBoolean(false)
    private val consentInFlight = AtomicBoolean(false)
    private val generation = AtomicInteger(0)
    private val signInGrant = SignInGrant(android.os.SystemClock::elapsedRealtime, generation::get)
    private val connections = Collections.synchronizedSet(mutableSetOf<HttpURLConnection>())
    private val transfers by lazy { GoogleTransfers(context.cacheDir) }
    private var signal: CancellationSignal? = null
    private var signInCall: PluginCall? = null
    private var authorizationComplete: ((AuthorizationResult) -> Unit)? = null
    private lateinit var authorizationLauncher: ActivityResultLauncher<IntentSenderRequest>
    private lateinit var pickerLauncher: ActivityResultLauncher<IntentSenderRequest>
    private var pendingPicker: Pair<Int, String>? = null
    private val credentialManager by lazy { CredentialManager.create(context) }
    private val authorizationClient by lazy { Identity.getAuthorizationClient(activity) }

    override fun load() {
        pickerLauncher = bridge.registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
            val pending = pendingPicker ?: return@registerForActivityResult
            pendingPicker = null
            consentInFlight.set(false)
            val (attempt, nonce) = pending
            if (attempt != generation.get() || !signingIn.get()) return@registerForActivityResult
            val data = result.data
            if (result.resultCode != Activity.RESULT_OK || data == null) {
                finishSignInError("Sign-in closed. Try again.", "GOOGLE_CANCELLED")
                return@registerForActivityResult
            }
            try {
                val google = Identity.getSignInClient(activity).getSignInCredentialFromIntent(data)
                verifyIdentity(attempt, nonce, requireNotNull(google.googleIdToken), google.id,
                    google.displayName, google.profilePictureUri?.toString())
            } catch (_: Exception) {
                finishSignInError("Google did not return an account", "GOOGLE_IDENTITY_FAILED")
            }
        }
        authorizationLauncher = bridge.registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
            consentInFlight.set(false)
            val callback = authorizationComplete
            authorizationComplete = null
            if (callback == null) return@registerForActivityResult
            if (result.resultCode != Activity.RESULT_OK || result.data == null) {
                finishSignInError("Google sign-in was cancelled", "GOOGLE_CANCELLED")
            } else {
                try { callback?.invoke(authorizationClient.getAuthorizationResultFromIntent(result.data)) }
                catch (_: Exception) { finishSignInError("Google could not give permission to save your games", "GOOGLE_AUTHORIZATION_FAILED") }
            }
        }
    }

    @PluginMethod fun signIn(call: PluginCall) {
        if (consentInFlight.get() || !signingIn.compareAndSet(false, true)) { call.reject("Google sign-in is already open", "GOOGLE_BUSY"); return }
        signInCall = call
        val attempt = generation.incrementAndGet()
        signInGrant.clear()
        transfers.close()
        signal = CancellationSignal()
        val random = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val nonce = Base64.getUrlEncoder().withoutPadding().encodeToString(random)
        val option = GetSignInWithGoogleOption.Builder(WEB_CLIENT_ID).setNonce(nonce).build()
        val request = GetCredentialRequest.Builder().addCredentialOption(option).build()
        GoogleIdTokenVerifier.prefetch(executor)
        activity.runOnUiThread {
            credentialManager.getCredentialAsync(activity, request, signal, ContextCompat.getMainExecutor(context), object : CredentialManagerCallback<GetCredentialResponse, GetCredentialException> {
                override fun onError(e: GetCredentialException) {
                    if (attempt != generation.get() || !signingIn.get()) return
                    if (needsGooglePicker(e)) openGooglePicker(attempt, nonce)
                    else credentialFailure(e).let { (message, code) -> finishSignInError(message, code) }
                }
                override fun onResult(result: GetCredentialResponse) {
                    if (attempt != generation.get()) return
                    val credential = result.credential
                    if (credential !is CustomCredential || credential.type != GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL) {
                        finishSignInError("Google did not return an account", "GOOGLE_IDENTITY_FAILED"); return
                    }
                    try {
                        val google = GoogleIdTokenCredential.createFrom(credential.data)
                        verifyIdentity(attempt, nonce, google.idToken, google.id, google.displayName, google.profilePictureUri?.toString())
                    } catch (_: Exception) {
                        finishSignInError("Google did not return an account", "GOOGLE_IDENTITY_FAILED")
                    }
                }
            })
        }
    }

    // Older Play services may expose only passwords and passkeys to Credential Manager.
    private fun openGooglePicker(attempt: Int, nonce: String) {
        fun failed() {
            if (attempt == generation.get() && signingIn.get()) {
                finishSignInError("Google couldn’t open sign-in. Check Google Play services.", "GOOGLE_PROVIDER_UNAVAILABLE")
            }
        }
        try {
            val request = GetSignInIntentRequest.builder().setServerClientId(WEB_CLIENT_ID).setNonce(nonce).build()
            Identity.getSignInClient(activity).getSignInIntent(request)
                .addOnCanceledListener { cancelCurrentAttempt(attempt) }
                .addOnFailureListener { failed() }
                .addOnSuccessListener { pending ->
                    if (attempt != generation.get() || !signingIn.get()) return@addOnSuccessListener
                    pendingPicker = attempt to nonce
                    consentInFlight.set(true)
                    try { pickerLauncher.launch(IntentSenderRequest.Builder(pending.intentSender).build()) }
                    catch (_: Exception) { pendingPicker = null; consentInFlight.set(false); failed() }
                }
        } catch (_: Exception) { failed() }
    }

    // A cancelled Play services Task skips both the success and failure listeners.
    private fun cancelCurrentAttempt(attempt: Int) {
        if (attempt == generation.get() && signingIn.get()) {
            finishSignInError("Sign-in closed. Try again.", "GOOGLE_CANCELLED")
        }
    }

    private fun verifyIdentity(attempt: Int, nonce: String, token: String, email: String, name: String?, photo: String?) {
        executor.execute {
            if (attempt != generation.get()) return@execute
            try {
                val claims = GoogleIdTokenVerifier.verify(token, WEB_CLIENT_ID, nonce)
                require(claims.getString("email").equals(email, ignoreCase = true)) { "Google account did not match" }
                val profile = JSObject().apply {
                    put("subject", claims.getString("sub"))
                    put("email", claims.getString("email"))
                    put("name", name ?: claims.optString("name").ifBlank { "Player" })
                    val picture = photo ?: claims.optString("picture")
                    if (safePhoto(picture)) put("photoUrl", picture)
                }
                activity.runOnUiThread { authorizeSignIn(profile, attempt) }
            } catch (_: Exception) {
                if (attempt == generation.get()) finishSignInError("Google could not check this account. Please try again when you are online.", "GOOGLE_IDENTITY_FAILED")
            }
        }
    }

    private fun authorizationRequest(email: String) = AuthorizationRequest.builder()
        .setAccount(Account(email, "com.google"))
        .setRequestedScopes(listOf(Scope(DRIVE_FILE_SCOPE)))
        .setOptOutIncludingGrantedScopes(true)
        .build()

    private fun authorizeSignIn(profile: JSObject, attempt: Int) {
        if (attempt != generation.get()) return
        authorizationClient.authorize(authorizationRequest(requireNotNull(profile.getString("email"))))
            .addOnCanceledListener { cancelCurrentAttempt(attempt) }
            .addOnSuccessListener { result ->
                if (attempt != generation.get()) return@addOnSuccessListener
                if (result.hasResolution()) {
                    val pending = result.pendingIntent
                    if (pending == null) { finishSignInError("Google could not open the permission screen", "GOOGLE_AUTHORIZATION_FAILED"); return@addOnSuccessListener }
                    authorizationComplete = { completed -> finishSignIn(profile, completed, attempt) }
                    try { consentInFlight.set(true); authorizationLauncher.launch(IntentSenderRequest.Builder(pending.intentSender).build()) }
                    catch (_: Exception) { consentInFlight.set(false); finishSignInError("Google could not open the permission screen", "GOOGLE_AUTHORIZATION_FAILED") }
                } else finishSignIn(profile, result, attempt)
            }
            .addOnFailureListener { if (attempt == generation.get()) finishSignInError("Google could not give permission to save your games", "GOOGLE_AUTHORIZATION_FAILED") }
    }

    private fun finishSignIn(profile: JSObject, authorization: AuthorizationResult, attempt: Int) {
        if (attempt != generation.get()) return
        if (authorization.accessToken.isNullOrBlank() || !authorization.grantedScopes.contains(DRIVE_FILE_SCOPE)) {
            finishSignInError("Allow this app to save its files in your Drive to continue", "GOOGLE_PERMISSION_REQUIRED"); return
        }
        try {
            SecureStore.set(context, ACCOUNT_KEY, profile.toString()) // Profile metadata only, never any token.
            signInGrant.remember(attempt, requireNotNull(profile.getString("subject")),
                requireNotNull(authorization.accessToken), requireNotNull(profile.getString("email")))
            android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
                { signInGrant.clear(attempt) }, SignInGrant.WINDOW_MS
            )
            val call = signInCall
            signInCall = null; authorizationComplete = null; signingIn.set(false); signal = null
            call?.resolve(profile)
        } catch (_: Exception) { finishSignInError("This phone could not remember the account", "GOOGLE_STORAGE_FAILED") }
    }

    private fun finishSignInError(message: String, code: String) {
        signInGrant.clear()
        val call = signInCall
        signInCall = null; authorizationComplete = null; signingIn.set(false); signal = null
        call?.reject(message, code) // Deliberately omit provider exceptions, which may contain private details.
    }

    private fun cachedProfile(): JSObject? = try {
        val raw = SecureStore.get(context, ACCOUNT_KEY)
        if (raw == null) null else {
            val stored = JSONObject(raw)
            if (stored.optString("subject").isBlank() || stored.optString("email").isBlank()) null
            else JSObject().apply {
                put("subject", stored.getString("subject")); put("name", stored.optString("name", "Player")); put("email", stored.getString("email"))
                val photo = stored.optString("photoUrl"); if (safePhoto(photo)) put("photoUrl", photo)
            }
        }
    } catch (_: Exception) { null }

    @PluginMethod fun restore(call: PluginCall) { call.resolve(JSObject().apply { put("account", cachedProfile() ?: JSONObject.NULL) }) }

    @PluginMethod fun signOut(call: PluginCall) {
        generation.incrementAndGet(); signal?.cancel(); finishSignInError("Google sign-in was cancelled", "GOOGLE_CANCELLED")
        transfers.close()
        synchronized(connections) { connections.toList().forEach { it.disconnect() }; connections.clear() }
        SecureStore.remove(context, ACCOUNT_KEY)
        credentialManager.clearCredentialStateAsync(ClearCredentialStateRequest(), null, ContextCompat.getMainExecutor(context), object : CredentialManagerCallback<Void?, ClearCredentialException> {
            override fun onResult(result: Void?) { call.resolve() }
            override fun onError(e: ClearCredentialException) { call.resolve() } // Local sign-out already succeeded; no token/profile remains in this app.
        })
    }

    private fun tokenFor(profile: JSObject, attempt: Int): String {
        check(!signingIn.get() && attempt == generation.get()) { "Account changed" }
        signInGrant.get(attempt, requireNotNull(profile.getString("subject")))?.let { return it }
        val authorization = Tasks.await(authorizationClient.authorize(authorizationRequest(requireNotNull(profile.getString("email")))), 30, TimeUnit.SECONDS)
        check(!authorization.hasResolution() && authorization.grantedScopes.contains(DRIVE_FILE_SCOPE)) { "Sign in again to allow saving to Drive" }
        val token = authorization.accessToken
        check(!token.isNullOrBlank()) { "Sign in again to allow saving to Drive" }
        check(attempt == generation.get()) { "Account changed" }
        return token
    }

    private fun transferJob(call: PluginCall, work: (Int) -> JSObject) {
        val attempt = generation.get()
        executor.execute {
            try {
                check(!signingIn.get() && generation.get() == attempt)
                val result = work(attempt)
                if (generation.get() != attempt) {
                    result.getString("id")?.let { transfers.release(it) }
                    error("Account changed")
                }
                call.resolve(result)
            } catch (_: Exception) {
                call.reject("Could not transfer this save. Try again.", "GOOGLE_TRANSFER_FAILED")
            }
        }
    }

    @PluginMethod fun beginTransfer(call: PluginCall) = transferJob(call) { attempt ->
        check(cachedProfile() != null)
        JSObject().apply { put("id", transfers.begin(attempt)) }
    }

    @PluginMethod fun appendTransfer(call: PluginCall) = transferJob(call) { attempt ->
        val transfer = transfers.get(requireNotNull(call.getString("id")), attempt)
        transfer.append(requireNotNull(call.getInt("index")), requireNotNull(call.getString("chunk")))
        JSObject()
    }

    @PluginMethod fun readTransfer(call: PluginCall) = transferJob(call) { attempt ->
        val transfer = transfers.get(requireNotNull(call.getString("id")), attempt)
        val (chunk, done) = transfer.read(requireNotNull(call.getInt("index")))
        JSObject().apply { put("chunk", chunk); put("done", done) }
    }

    @PluginMethod fun closeTransfer(call: PluginCall) {
        transfers.release(call.getString("id") ?: "")
        call.resolve()
    }

    @PluginMethod fun request(call: PluginCall) {
        val rawUrl = call.getString("url") ?: ""
        val url = GoogleUrlPolicy.parseAllowed(rawUrl)
        val method = call.getString("method") ?: "GET"
        val headers = call.getObject("headers") ?: JSObject()
        val safeHeaders = mutableMapOf<String, String>()
        val iterator = headers.keys()
        while (iterator.hasNext()) {
            val name = iterator.next()
            val value = headers.optString(name)
            if (name.lowercase() !in setOf("accept", "content-type", "if-match", "if-none-match") || value.contains('\r') || value.contains('\n')) { call.reject("This Google request is not allowed", "BAD_ARGS"); return }
            safeHeaders[name] = value
        }
        if (url == null || method !in setOf("GET", "POST", "PATCH", "PUT") || signingIn.get()) { call.reject("This Google request is not allowed now", "BAD_ARGS"); return }
        val attempt = generation.get()
        // Only the current, verified sign-in may reuse the profile it just
        // persisted. Avoid a blocking Keystore decrypt per initial Drive GET.
        val profile = signInGrant.profile(attempt)?.let { identity ->
            JSObject().apply { put("subject", identity.subject); put("email", identity.email) }
        } ?: cachedProfile()
        if (profile == null) { call.reject("Sign in to save your games", "GOOGLE_SIGNED_OUT"); return }
        val body = call.getString("body")
        val requested = call.getString("transferId")
        val download = call.getBoolean("download") == true && method == "GET" && body == null && requested == null
        executor.execute {
            var id = requested
            try {
                if (download) id = transfers.begin(attempt)
                val transfer = id?.let { transfers.get(it, attempt) }
                if (transfer != null) {
                    require(body == null)
                    transfer.start()
                    require(method != "GET" || transfer.uploadBytes == 0L)
                }
                var token = tokenFor(profile, attempt)
                var response = http(url, method, safeHeaders, body, token, attempt, transfer)
                if (response.getInteger("status") == 401) {
                    signInGrant.clear(attempt)
                    Tasks.await(authorizationClient.clearToken(ClearTokenRequest.builder().setToken(token).build()), 30, TimeUnit.SECONDS)
                    token = tokenFor(profile, attempt) // SDK refresh, once; no backend code or refresh token enters the app.
                    response = http(url, method, safeHeaders, body, token, attempt, transfer)
                }
                check(attempt == generation.get()) { "Account changed" }
                transfer?.ready()
                if (download && transfer != null) {
                    // Keep the existing archive size and UTF-8 checks. Complete
                    // small responses in one bridge call and stream larger ones.
                    if (response.getLong("responseBytes")!! <= GoogleTransfer.CHUNK) {
                        val (chunk, done) = transfer.read(0)
                        check(done)
                        response.put("body", chunk)
                        transfers.release(requireNotNull(id))
                    } else response.put("transferId", requireNotNull(id))
                }
                check(attempt == generation.get()) { "Account changed" }
                call.resolve(response)
            } catch (_: Exception) {
                id?.let { transfers.release(it) }
                call.reject("Google could not finish saving. Your games are still on this phone. Try again, or sign in again if permission changed.", "GOOGLE_REQUEST_FAILED")
            }
        }
    }

    private fun http(initial: URL, method: String, headers: Map<String, String>, body: String?, token: String, attempt: Int, transfer: GoogleTransfer?): JSObject {
        var url = initial
        val encodedBody = body?.toByteArray(StandardCharsets.UTF_8)
        require((encodedBody?.size ?: 0) <= INLINE_LIMIT) { "Use a transfer for large saves" }
        for (redirect in 0..5) {
            check(attempt == generation.get()) { "Account changed" }
            val connection = url.openConnection() as HttpURLConnection
            connections.add(connection)
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 30_000; connection.readTimeout = 30_000
            connection.requestMethod = method
            headers.forEach { (name, value) -> connection.setRequestProperty(name, value) }
            connection.setRequestProperty("Authorization", "Bearer $token")
            if (method == "GET") {
                connection.setRequestProperty("Accept-Encoding", "gzip")
                connection.setRequestProperty("User-Agent", "ChessBoy/Android (gzip)")
            } else connection.setRequestProperty("Accept-Encoding", "identity")
            try {
                if (transfer != null && transfer.uploadBytes > 0) {
                    connection.doOutput = true
                    connection.setFixedLengthStreamingMode(transfer.uploadBytes)
                    connection.outputStream.use { transfer.send(it) }
                } else if (encodedBody != null && method != "GET") {
                    connection.doOutput = true
                    connection.setFixedLengthStreamingMode(encodedBody.size)
                    connection.outputStream.use { it.write(encodedBody) }
                }
                val status = connection.responseCode
                if (status in setOf(301, 302, 303, 307, 308)) {
                    require(redirect < 5 && (method == "GET" || status == 307 || status == 308)) { "Unexpected redirect" }
                    url = GoogleUrlPolicy.resolveRedirect(url, connection.getHeaderField("Location") ?: "") ?: throw IllegalArgumentException("Redirect not allowed")
                    continue
                }
                val raw = when {
                    status == 304 || status == 204 -> null
                    status >= 400 -> connection.errorStream
                    else -> connection.inputStream
                }
                val input = googleResponseStream(raw, connection.contentEncoding)
                val responseHeaders = JSObject()
                for (name in listOf("ETag", "Content-Type", "Retry-After")) connection.getHeaderField(name)?.let { responseHeaders.put(name.lowercase(), it) }
                return JSObject().apply {
                    put("status", status)
                    put("headers", responseHeaders)
                    if (transfer != null) {
                        put("responseBytes", input.use { transfer.receive(it) })
                        put("body", "")
                    } else {
                        val output = ByteArrayOutputStream()
                        input.use { GoogleTransfer.copyBounded(it, output, INLINE_LIMIT) }
                        put("body", output.toString(StandardCharsets.UTF_8.name()))
                    }
                }
            } finally { connections.remove(connection); connection.disconnect() }
        }
        throw IllegalArgumentException("Too many redirects")
    }

    override fun handleOnDestroy() {
        generation.incrementAndGet(); signal?.cancel(); finishSignInError("The sign-in screen closed. Please try again.", "GOOGLE_CANCELLED")
        transfers.close()
        synchronized(connections) { connections.toList().forEach { it.disconnect() }; connections.clear() }
        executor.shutdownNow()
        super.handleOnDestroy()
    }

    private fun safePhoto(raw: String): Boolean = try { val uri = URI(raw); uri.scheme == "https" && uri.userInfo == null && Regex("lh[0-9]+\\.googleusercontent\\.com").matches(uri.host ?: "") } catch (_: Exception) { false }

    companion object {
        // Sponsor-provided public ID: BRD v17+ PDF page4/R17.1; tmp/pdfs/brd-v17.txt lines91–96.
        // External package/signing-SHA registration and real-device consent are not verified by compilation.
        // There is deliberately no client secret.
        const val WEB_CLIENT_ID = "1025930961394-vsq1fqn0pq93c9c7qv75v9pslgj49cjo.apps.googleusercontent.com"
        const val DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file"
        private const val ACCOUNT_KEY = "google_account"
        private const val INLINE_LIMIT = 1024L * 1024 // Older callers may still send small direct requests.
    }
}

// Decode before the bounded copy so the archive ceiling applies to expanded data.
internal fun googleResponseStream(raw: InputStream?, encoding: String?): InputStream? {
    if (raw == null) return null
    try {
        return when (encoding?.trim()?.lowercase()) {
            null, "", "identity" -> raw
            "gzip" -> GZIPInputStream(raw)
            else -> error("Unsupported Google response encoding")
        }
    } catch (failure: Exception) {
        raw.close()
        throw failure
    }
}

internal fun needsGooglePicker(error: GetCredentialException): Boolean =
    error is NoCredentialException && credentialFailure(error).second == "GOOGLE_NO_ACCOUNT"

// Never send provider diagnostics or account information to the WebView.
internal fun credentialFailure(error: GetCredentialException): Pair<String, String> = when {
    error.message?.contains("Developer console is not set up correctly", ignoreCase = true) == true ->
        "Google sign-in needs app setup." to "GOOGLE_CLIENT_CONFIGURATION"
    error is GetCredentialCancellationException -> "Sign-in closed. Try again." to "GOOGLE_CANCELLED"
    error is NoCredentialException -> "Choose a Google account on this device." to "GOOGLE_NO_ACCOUNT"
    error is GetCredentialInterruptedException -> "Sign-in stopped. Try again." to "GOOGLE_INTERRUPTED"
    error is GetCredentialProviderConfigurationException || error is GetCredentialUnsupportedException ->
        "Check Google Play services on this device." to "GOOGLE_PROVIDER_UNAVAILABLE"
    else -> "Couldn’t sign in. Check your connection and retry." to "GOOGLE_SIGN_IN_FAILED"
}
