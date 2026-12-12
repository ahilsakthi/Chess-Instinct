package org.grandmasterforge.app.google

import java.net.URI
import java.net.URL

/** Only these Google data endpoints may receive a native OAuth bearer credential. */
object GoogleUrlPolicy {
    private val drive = Regex("^/(?:upload/)?drive/v3/files(?:/[A-Za-z0-9_-]+)?$")
    private val sheets = Regex("^/v4/spreadsheets/[A-Za-z0-9_-]+(?::batchUpdate)?$")
    private val traversal = Regex("(?:^|/)\\.{1,2}(?:/|$)|%2f|%5c|%2e|\\\\", RegexOption.IGNORE_CASE)
    fun parseAllowed(raw: String): URL? {
        if (raw != raw.trim() || traversal.containsMatchIn(raw.substringBefore('?'))) return null
        val uri = try { URI(raw) } catch (_: Exception) { return null }
        if (uri.scheme != "https" || uri.userInfo != null || uri.fragment != null || uri.port != -1 && uri.port != 443) return null
        val allowed = uri.host == "www.googleapis.com" && drive.matches(uri.rawPath ?: "") || uri.host == "sheets.googleapis.com" && sheets.matches(uri.rawPath ?: "")
        return if (allowed) try { uri.toURL() } catch (_: Exception) { null } else null
    }
    fun resolveRedirect(current: URL, location: String): URL? = try { parseAllowed(URL(current, location).toString()) } catch (_: Exception) { null }
}
