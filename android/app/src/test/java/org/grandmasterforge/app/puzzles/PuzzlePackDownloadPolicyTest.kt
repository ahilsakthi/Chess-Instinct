package org.grandmasterforge.app.puzzles

import java.io.IOException
import java.io.InterruptedIOException
import java.net.CookieHandler
import java.net.URI
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PuzzlePackDownloadPolicyTest {
    private val catalog = "$BASE/puzzle-packs.catalog.json"
    private val cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/test?exp=temporary"

    @Test fun wiredNativeReaderDoesNotRejectCapacitorsProcessCookieHandler() {
        val previous = CookieHandler.getDefault()
        val installed = object : CookieHandler() {
            override fun get(uri: URI, headers: Map<String, List<String>>): Map<String, List<String>> = error("Cookie access")
            override fun put(uri: URI, headers: Map<String, List<String>>) = error("Cookie access")
        }
        CookieHandler.setDefault(installed)
        try {
            // An unattached plugin has no Android Context, so this cannot reach a socket.
            val plugin = PuzzlePackDownloadPlugin()
            val field = plugin.javaClass.getDeclaredField("reader").apply { isAccessible = true }
            val read = field.get(plugin) as PuzzlePackAssetReader
            val result = runCatching { read.read(PuzzlePackDownloadPolicy.request(catalog, 8)!!) }.exceptionOrNull()
            assertNotEquals("Anonymous request unavailable", result?.message)

            val asset = reader { request ->
                assertEquals(catalog, request.url)
                assertEquals(mapOf("Accept-Encoding" to "identity"), request.headers)
                assertTrue(CookieHandler.getDefault() === installed)
                val chunk = request.transfer.response(catalog, 200, emptyList())!!
                chunk.put(7)
                request.transfer.received(chunk)
                request.transfer.succeeded(catalog)
            }.read(PuzzlePackDownloadPolicy.request(catalog, 8)!!)!!
            assertArrayEquals(byteArrayOf(7), asset.bytes)
            assertTrue(CookieHandler.getDefault() === installed)
        } finally { CookieHandler.setDefault(previous) }
    }

    @Test fun onlyThePinnedGithubAssetsCanStartADownload() {
        val allowed = listOf(catalog, "$BASE/practice-plus-001.manifest.json", "$BASE/practice-plus-064.ndjson.gz")
        allowed.forEach { assertEquals(URI(it), PuzzlePackDownloadPolicy.request(it, 75)?.uri) }
        val forbidden = listOf(
            catalog.replace("https:", "http:"), catalog.replace("Chess-Instinct", "different-repo"),
            catalog.replace("puzzle-packs/", "v1.2.3/"), catalog.replace("github.com", "github.com.example.org"),
            catalog.replace("github.com", "foo@github.com"), catalog.replace("github.com", "github.com:8080"),
            "$catalog?parameter=1", "$catalog#fragment", "$BASE/../puzzle-packs/puzzle-packs.catalog.json",
            "$BASE/%70uzzle-packs.catalog.json", "$BASE/puzzles.apk", "$BASE/practice-plus-000.ndjson.gz",
            "$BASE/practice-plus-065.ndjson.gz", cdn,
        )
        forbidden.forEach { assertNull(it, PuzzlePackDownloadPolicy.request(it, 75)) }
        assertNull(PuzzlePackDownloadPolicy.request(catalog, 128 * 1024 + 1))
        assertNull(PuzzlePackDownloadPolicy.request("$BASE/extra-001.manifest.json", 16 * 1024 + 1))
        assertNull(PuzzlePackDownloadPolicy.request("$BASE/extra-001.ndjson.gz", 2 * 1024 * 1024 + 1))
        assertNull(PuzzlePackDownloadPolicy.request(catalog, 0))
    }

    @Test fun checksRedirectsBeforeConnectingAndPermitsFourHops() {
        val request = PuzzlePackDownloadPolicy.request(catalog, 10)!!
        val result = reader { plan ->
            for (hop in 1..4) assertTrue(plan.transfer.redirect("$cdn&hop=$hop"))
            val chunk = plan.transfer.response("$cdn&hop=4", 200, emptyList())!!
            assertTrue(chunk.isDirect)
            chunk.put(byteArrayOf(1, 2))
            plan.transfer.received(chunk)
            plan.transfer.succeeded("$cdn&hop=4")
        }.read(request)!!
        assertEquals("$cdn&hop=4", result.finalUrl)
        assertArrayEquals(byteArrayOf(1, 2), result.bytes)

        val looping = reader { plan ->
            repeat(4) { assertTrue(plan.transfer.redirect(cdn)) }
            assertFalse(plan.transfer.redirect(cdn))
        }
        assertThrows(IOException::class.java) { looping.read(request) }
        for (url in listOf("/unresolved-relative", "https://example.com/elsewhere", cdn.replace("https:", "http:"), "$cdn#fragment",
            cdn.replace("release-assets.githubusercontent.com", "user@release-assets.githubusercontent.com"),
            cdn.replace("release-assets.githubusercontent.com", "release-assets.githubusercontent.com:8443"),
            "https://github.com/other/repo/releases/download/puzzle-packs/puzzle-packs.catalog.json")) {
            val unsafe = reader { plan -> assertFalse(plan.transfer.redirect(url)) }
            assertThrows(IOException::class.java) { unsafe.read(request) }
        }
    }

    @Test fun checksEncodingAndContentLengthBeforeOpeningBodyAndReturnsNullOnlyFor404() {
        val request = PuzzlePackDownloadPolicy.request(catalog, 4)!!
        for (headers in listOf(listOf("Content-Length" to "5"), listOf("Content-Length" to "broken"),
            listOf("Content-Encoding" to "gzip"), listOf("Content-Length" to "4", "content-length" to "3"))) {
            val bad = reader { plan -> assertNull(plan.transfer.response(catalog, 200, headers)) }
            assertThrows(IOException::class.java) { bad.read(request) }
        }
        val notFound = reader { plan ->
            assertNull(plan.transfer.response(catalog, 404, emptyList()))
            plan.transfer.cancelled()
        }
        assertNull(notFound.read(request))
        val forbidden = reader { plan -> assertNull(plan.transfer.response(catalog, 403, emptyList())) }
        assertThrows(IOException::class.java) { forbidden.read(request) }
        val exact = reader { plan ->
            val chunk = plan.transfer.response(catalog, 200, listOf("Content-Length" to "4"))!!
            chunk.put(byteArrayOf(0, 1, 2, 3))
            assertEquals(1, plan.transfer.received(chunk)!!.remaining())
            plan.transfer.succeeded(catalog)
        }
        assertArrayEquals(byteArrayOf(0, 1, 2, 3), exact.read(request)!!.bytes)
    }

    @Test fun aMissingOrFalseLengthCanNeverReadPastTheOneByteOverflowProbe() {
        val request = PuzzlePackDownloadPolicy.request(catalog, 8193)!!
        val unlimited = reader { plan ->
            val first = plan.transfer.response(catalog, 200, emptyList())!!
            assertEquals(8192, first.remaining())
            first.put(ByteArray(8192))
            val rest = plan.transfer.received(first)!!
            assertEquals(2, rest.remaining())
            rest.put(ByteArray(2))
            assertNull(plan.transfer.received(rest))
        }
        assertThrows(IOException::class.java) { unlimited.read(request) }
        val truncated = reader { plan ->
            val chunk = plan.transfer.response(catalog, 200, listOf("Content-Length" to "5"))!!
            chunk.put(ByteArray(4))
            plan.transfer.received(chunk)
            plan.transfer.succeeded(catalog)
        }
        assertThrows(IOException::class.java) { truncated.read(request) }
    }

    @Test fun aStalledRequestIsCancelledOnItsDeadlineAndLateCallbacksAreIgnored() {
        var cancelled = false
        val stalled = PuzzlePackAssetReader(timeoutMs = 10) { plan ->
            PackRequestCall(start = {}, cancel = {
                cancelled = true
                assertFalse(plan.transfer.redirect(cdn))
                assertNull(plan.transfer.response(catalog, 200, emptyList()))
            })
        }
        assertThrows(InterruptedIOException::class.java) { stalled.read(PuzzlePackDownloadPolicy.request(catalog, 17)!!) }
        assertTrue(cancelled)
    }

    private fun reader(send: (PackRequestPlan) -> Unit) = PuzzlePackAssetReader { plan ->
        PackRequestCall(start = { send(plan) }, cancel = plan.transfer::cancelled)
    }

    private companion object {
        const val BASE = "https://github.com/ahilsakthi/Chess-Instinct/releases/download/puzzle-packs"
    }
}
