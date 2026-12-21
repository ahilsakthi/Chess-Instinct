package org.grandmasterforge.app.google

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Files
import org.junit.Assert.*
import org.junit.Test

class GoogleTransferTest {
    @Test fun gzipAndIdentityPreserveExactBytesAndEnforceExpandedLimit() {
        val original = "♟😀\n".repeat(8192).toByteArray()
        val packed = ByteArrayOutputStream().apply {
            java.util.zip.GZIPOutputStream(this).use { it.write(original) }
        }.toByteArray()
        assertTrue(packed.size < original.size)
        for (encoding in listOf(null, "identity", "GZip")) {
            val source = if (encoding == "GZip") packed else original
            val output = ByteArrayOutputStream()
            googleResponseStream(source.inputStream(), encoding).use {
                GoogleTransfer.copyBounded(it, output, original.size.toLong())
            }
            assertArrayEquals(original, output.toByteArray())
        }
        assertThrows(IllegalArgumentException::class.java) {
            googleResponseStream(packed.inputStream(), "gzip").use {
                GoogleTransfer.copyBounded(it, ByteArrayOutputStream(), original.size - 1L)
            }
        }
        assertThrows(java.io.IOException::class.java) { googleResponseStream(original.inputStream(), "gzip") }
        assertThrows(IllegalStateException::class.java) { googleResponseStream(original.inputStream(), "br") }
        assertNull(googleResponseStream(null, "gzip"))
    }

    private fun withStore(test: (GoogleTransfers) -> Unit) {
        val directory = Files.createTempDirectory("google-bridge-test").toFile()
        GoogleTransfers(directory).use(test)
        assertTrue(directory.listFiles()!!.isEmpty())
        assertTrue(directory.delete())
    }

    @Test fun boundedUploadAndDownloadReplayWithUnicode() = withStore { store ->
        val id = store.begin(1)
        val file = store.get(id, 1)
        val text = "x".repeat(GoogleTransfer.CHUNK - 1) + "😀♚\n"
        file.append(0, text.take(GoogleTransfer.CHUNK - 1))
        file.append(1, "😀♚\n")
        file.start()
        assertEquals(text.toByteArray().size.toLong(), file.uploadBytes)
        val upload = ByteArrayOutputStream()
        file.send(upload)
        assertEquals(text, upload.toString("UTF-8"))
        file.receive("expired token".byteInputStream())
        upload.reset()
        file.send(upload)
        assertEquals(text, upload.toString("UTF-8"))
        val reply = text + text
        assertEquals(reply.toByteArray().size.toLong(), file.receive(reply.byteInputStream()))
        file.ready()
        val result = StringBuilder()
        var cursor = 0
        while (true) {
            val (chunk, done) = file.read(cursor++)
            assertTrue(chunk.length <= GoogleTransfer.CHUNK)
            assertFalse(chunk.lastOrNull()?.isHighSurrogate() == true)
            result.append(chunk)
            if (done) break
        }
        assertEquals(reply, result.toString())
        assertThrows(IllegalStateException::class.java) { file.read(cursor) }
        store.release(id)
        store.release(id)
    }

    @Test fun rejectsMalformedOrderOversizedChunksAndForeignHandles() = withStore { store ->
        val id = store.begin(5)
        val file = store.get(id, 5)
        assertThrows(IllegalStateException::class.java) { store.get(id, 6) }
        assertThrows(IllegalStateException::class.java) { store.get("../foreign", 5) }
        assertThrows(IllegalStateException::class.java) { file.append(1, "a") }
        assertThrows(IllegalArgumentException::class.java) { file.append(0, "a".repeat(GoogleTransfer.CHUNK + 1)) }
        assertThrows(java.nio.charset.CharacterCodingException::class.java) { file.append(0, "\uD800") }
        assertThrows(IllegalStateException::class.java) { file.read(0) }
        file.start()
        assertThrows(IllegalStateException::class.java) { file.start() }
        assertThrows(IllegalStateException::class.java) { file.append(0, "a") }
        assertEquals(0L, file.receive(null)) // 304 with no body.
        file.ready()
        assertThrows(IllegalStateException::class.java) { file.read(1) }
        assertEquals("" to true, file.read(0))
        store.begin(5)
        assertThrows(IllegalStateException::class.java) { store.begin(5) }
        store.close()
        assertThrows(IllegalStateException::class.java) { store.get(id, 5) }
    }

    @Test fun largeRoundTripUsesFixedSizeWindows() = withStore { store ->
        val file = store.get(store.begin(3), 3)
        val block = "z".repeat(GoogleTransfer.CHUNK)
        // Reproduce the 80 MiB failure size without creating a single giant string in the test.
        val blocks = 1280
        repeat(blocks) { file.append(it, block) }
        file.start()
        var bytes = 0L
        file.send(object : OutputStream() {
            override fun write(b: Int) = error("Expected block writes")
            override fun write(b: ByteArray, off: Int, len: Int) {
                assertTrue(len <= GoogleTransfer.CHUNK)
                bytes += len
            }
        })
        assertEquals(80L * 1024 * 1024, bytes)
        val source = object : InputStream() {
            var left = blocks
            override fun read(): Int = error("Expected block reads")
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (left-- == 0) return -1
                b.fill(122)
                return len
            }
        }
        assertEquals(bytes, file.receive(source))
        file.ready()
        repeat(blocks) {
            val (chunk, done) = file.read(it)
            assertEquals(block, chunk)
            assertEquals(it == blocks - 1, done)
        }
    }

    @Test fun aResponseCannotExceedItsByteLimit() {
        val target = ByteArrayOutputStream()
        assertThrows(IllegalArgumentException::class.java) {
            GoogleTransfer.copyBounded("abcdef".byteInputStream(), target, 5L)
        }
        assertEquals(0, target.size())
    }
}
