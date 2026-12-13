package org.grandmasterforge.app.google

import java.io.Closeable
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.PushbackReader
import java.nio.channels.Channels
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption
import java.util.UUID

/** The bridge sees only random handles. Files live outside cache/share and never contain OAuth headers. */
internal class GoogleTransfers(private val directory: File) : Closeable {
    private val active = mutableMapOf<String, GoogleTransfer>()

    @Synchronized fun begin(generation: Int): String {
        // Match the two Google HTTP workers. Bound disk use even if a WebView stops consuming replies.
        check(active.size < 2)
        val id = UUID.randomUUID().toString()
        active[id] = GoogleTransfer(directory, generation)
        return id
    }

    @Synchronized fun get(id: String, generation: Int): GoogleTransfer =
        checkNotNull(active[id]?.takeIf { it.generation == generation })

    @Synchronized fun release(id: String) { active.remove(id)?.close() }

    @Synchronized override fun close() {
        active.keys.toList().forEach { release(it) }
    }
}

internal class GoogleTransfer(directory: File, val generation: Int) : Closeable {
    companion object {
        // Same archive ceiling as local backup. JSON bridge messages stay below 64K UTF-16 units.
        const val MAX_BYTES = 200L * 1024 * 1024
        const val CHUNK = 64 * 1024

        fun copyBounded(input: InputStream?, output: OutputStream, limit: Long): Long {
            if (input == null) return 0
            var count = 0L
            val buffer = ByteArray(CHUNK)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) return count
                count += n
                require(count <= limit)
                output.write(buffer, 0, n)
            }
        }
    }

    // Android unlinks DELETE_ON_CLOSE files at open, so even abrupt process death releases the data.
    private val channel = FileChannel.open(
        File(directory, "google-${UUID.randomUUID()}.tmp").toPath(),
        StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE, StandardOpenOption.READ,
        StandardOpenOption.DELETE_ON_CLOSE
    )
    private enum class Phase { APPEND, REQUEST, READ, DONE }
    @Volatile private var phase = Phase.APPEND
    private var index = 0
    private var reader: PushbackReader? = null
    var uploadBytes = 0L
        private set

    @Synchronized fun append(next: Int, chunk: String) {
        check(phase == Phase.APPEND && index == next)
        require(chunk.length in 1..CHUNK)
        val bytes = chunk.encodeToByteArray(throwOnInvalidSequence = true)
        require(uploadBytes + bytes.size <= MAX_BYTES)
        Channels.newOutputStream(channel).write(bytes)
        uploadBytes += bytes.size
        index++
    }

    @Synchronized fun start() {
        check(phase == Phase.APPEND)
        phase = Phase.REQUEST
        index = 0
    }

    // The same request can be replayed after a redirect or a single 401 refresh.
    fun send(output: OutputStream) {
        check(phase == Phase.REQUEST)
        channel.position(0)
        val input = Channels.newInputStream(channel)
        val buffer = ByteArray(CHUNK)
        var remaining = uploadBytes
        while (remaining > 0) {
            val count = input.read(buffer, 0, minOf(remaining, CHUNK.toLong()).toInt())
            check(count > 0)
            output.write(buffer, 0, count)
            remaining -= count
        }
    }

    fun receive(input: InputStream?): Long {
        check(phase == Phase.REQUEST)
        channel.truncate(uploadBytes).position(uploadBytes)
        return copyBounded(input, Channels.newOutputStream(channel), MAX_BYTES)
    }

    @Synchronized fun ready() {
        check(phase == Phase.REQUEST)
        channel.position(uploadBytes)
        reader = PushbackReader(Channels.newReader(channel, Charsets.UTF_8.newDecoder(), -1), 2)
        phase = Phase.READ
    }

    @Synchronized fun read(next: Int): Pair<String, Boolean> {
        check(phase == Phase.READ && next == index)
        val source = checkNotNull(reader)
        val chars = CharArray(CHUNK)
        var count = 0
        while (count < CHUNK) {
            val n = source.read(chars, count, CHUNK - count)
            if (n < 0) break
            count += n
        }
        // A supplementary character must survive the JSON bridge as a complete surrogate pair.
        if (count > 0 && chars[count - 1].isHighSurrogate()) source.unread(chars[--count].code)
        val peek = source.read()
        if (peek >= 0) source.unread(peek) else phase = Phase.DONE
        index++
        return String(chars, 0, count) to (peek < 0)
    }

    override fun close() = channel.close()
}
