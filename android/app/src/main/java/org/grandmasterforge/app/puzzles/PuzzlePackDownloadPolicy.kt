package org.grandmasterforge.app.puzzles

import java.io.IOException
import java.io.InterruptedIOException
import java.net.URI
import java.nio.ByteBuffer
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

internal object PuzzlePackDownloadPolicy {
    private const val RELEASE_PATH = "/ahilsakthi/Chess-Instinct/releases/download/puzzle-packs/"
    private const val CATALOG = "puzzle-packs.catalog.json"
    private const val CATALOG_LIMIT = 128 * 1024
    private const val MANIFEST_LIMIT = 16 * 1024
    private const val SHARD_LIMIT = 2 * 1024 * 1024
    private const val MAX_SHARDS = 64
    private val shardFile = Regex("[a-z0-9][a-z0-9-]{0,47}-([0-9]{3})\\.(manifest\\.json|ndjson\\.gz)")
    private val cdnHosts = setOf("objects.githubusercontent.com", "release-assets.githubusercontent.com")
    const val MAX_REDIRECTS = 4

    data class Request(val uri: URI, val maxBytes: Int)

    fun request(raw: String, maxBytes: Int): Request? {
        val uri = secureUri(raw) ?: return null
        if (!uri.host.equals("github.com", ignoreCase = true) || uri.rawQuery != null || !uri.rawPath.startsWith(RELEASE_PATH)) return null
        val file = uri.rawPath.removePrefix(RELEASE_PATH)
        val cap = if (file == CATALOG) CATALOG_LIMIT else {
            val match = shardFile.matchEntire(file) ?: return null
            if (match.groupValues[1].toInt() !in 1..MAX_SHARDS) return null
            if (match.groupValues[2] == "manifest.json") MANIFEST_LIMIT else SHARD_LIMIT
        }
        return if (maxBytes in 1..cap) Request(uri, maxBytes) else null
    }

    /** UrlRequest supplies absolute redirect targets before followRedirect() is called. */
    fun releaseUrl(origin: URI, raw: String): URI? {
        val target = secureUri(raw) ?: return null
        if (target.host.lowercase(Locale.ROOT) in cdnHosts) return target
        // A redirect back to github.com can identify only the asset originally requested from the pinned release.
        return if (target.host.equals("github.com", ignoreCase = true) && target.rawPath == origin.rawPath && target.rawQuery == null) target else null
    }

    private fun secureUri(raw: String): URI? {
        val uri = try { URI(raw) } catch (_: Exception) { return null }
        return if (uri.scheme.equals("https", ignoreCase = true) && uri.host != null && uri.rawUserInfo == null &&
            uri.rawFragment == null && (uri.port == -1 || uri.port == 443)) uri else null
    }

    fun requireLength(length: Long?, maxBytes: Int) {
        if (length != null && length !in 1L..maxBytes.toLong()) throw IOException("Invalid asset length")
    }
}

/** One direct chunk and one bounded result buffer. The extra byte detects an oversized stream without storing it. */
private class PackBody(maxBytes: Int, private val declaredLength: Long?) {
    private val bytes = ByteArray(declaredLength?.toInt() ?: maxBytes)
    private val chunk = ByteBuffer.allocateDirect(minOf(8192, bytes.size + 1))
    private var size = 0

    fun nextRead(): ByteBuffer {
        chunk.clear()
        chunk.limit(minOf(chunk.capacity(), bytes.size + 1 - size))
        return chunk
    }

    fun accept(data: ByteBuffer) {
        if (data !== chunk || data.position() == 0) throw IOException("Incomplete asset")
        data.flip()
        val count = data.remaining()
        if (count > bytes.size - size) throw IOException("Asset is too large")
        data.get(bytes, size, count)
        size += count
    }

    fun finish(): ByteArray {
        if (size == 0 || (declaredLength != null && size.toLong() != declaredLength)) throw IOException("Incomplete asset")
        return if (size == bytes.size) bytes else bytes.copyOf(size)
    }
}

internal data class PuzzlePackAsset(val bytes: ByteArray, val finalUrl: String)
internal data class PackRequestCall(val start: () -> Unit, val cancel: () -> Unit)
internal data class PackRequestPlan(val url: String, val headers: Map<String, String>, val transfer: PuzzlePackTransfer)

/** Callbacks are serialized by the HTTP engine's dedicated callback executor. */
internal class PuzzlePackTransfer(private val request: PuzzlePackDownloadPolicy.Request) {
    private val result = CompletableFuture<PuzzlePackAsset?>()
    private var redirects = 0
    private var body: PackBody? = null
    private var missing = false

    fun redirect(url: String): Boolean = checked {
        if (redirects >= PuzzlePackDownloadPolicy.MAX_REDIRECTS) throw IOException("Too many redirects")
        verifiedUrl(url)
        redirects++
        true
    } ?: false

    fun response(url: String, code: Int, headers: List<Pair<String, String>>): ByteBuffer? = checked {
        verifiedUrl(url)
        if (code == 404) {
            missing = true
            return@checked null // Cancel immediately. Publish the 404 only after cancellation completes.
        }
        if (code != 200) throw IOException("Asset download failed")
        val encoding = header(headers, "Content-Encoding")
        if (encoding != null && !encoding.equals("identity", ignoreCase = true)) throw IOException("Unsupported asset encoding")
        val length = header(headers, "Content-Length")?.let { it.toLongOrNull() ?: throw IOException("Invalid asset length") }
        PuzzlePackDownloadPolicy.requireLength(length, request.maxBytes)
        PackBody(request.maxBytes, length).also { body = it }.nextRead()
    }

    fun received(chunk: ByteBuffer): ByteBuffer? = checked {
        val stream = body ?: throw IOException("Missing response")
        stream.accept(chunk)
        stream.nextRead()
    }

    fun succeeded(url: String) { checked { result.complete(PuzzlePackAsset((body ?: throw IOException("Missing response")).finish(), verifiedUrl(url))) } }
    fun cancelled() { if (missing) result.complete(null) else failed() }
    fun failed() { result.completeExceptionally(IOException("Asset download failed")) }

    fun await(timeoutMs: Long): PuzzlePackAsset? = try { result.get(timeoutMs, TimeUnit.MILLISECONDS) }
        catch (error: ExecutionException) { throw (error.cause ?: error) }
        catch (_: TimeoutException) { throw InterruptedIOException("Asset download timed out") }

    private fun verifiedUrl(url: String): String = PuzzlePackDownloadPolicy.releaseUrl(request.uri, url)?.toASCIIString()
        ?: throw IOException("Invalid redirect")

    private fun header(headers: List<Pair<String, String>>, name: String): String? {
        val matches = headers.filter { it.first.equals(name, ignoreCase = true) }
        if (matches.size > 1) throw IOException("Invalid asset headers")
        return matches.firstOrNull()?.second
    }

    private inline fun <T> checked(action: () -> T): T? {
        if (result.isDone) return null
        return try { action() } catch (error: IOException) { result.completeExceptionally(error); null }
    }
}

/** Waits on a worker for a separate callback thread, with one deadline for the entire asset. */
internal class PuzzlePackAssetReader(private val timeoutMs: Long = 45_000, private val open: (PackRequestPlan) -> PackRequestCall) {
    fun read(request: PuzzlePackDownloadPolicy.Request): PuzzlePackAsset? {
        val transfer = PuzzlePackTransfer(request)
        val call = open(PackRequestPlan(request.uri.toASCIIString(), mapOf("Accept-Encoding" to "identity"), transfer))
        try {
            call.start()
            return transfer.await(timeoutMs)
        } finally {
            transfer.failed()
            call.cancel()
        }
    }
}
