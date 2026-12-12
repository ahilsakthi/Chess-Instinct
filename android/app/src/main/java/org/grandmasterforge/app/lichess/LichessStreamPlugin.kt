package org.grandmasterforge.app.lichess

import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.grandmasterforge.app.BuildConfig
import org.grandmasterforge.app.secure.SecureStore
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Native NDJSON streaming for the Lichess Board API bot bridge (FR-LICH-09, build guide C-4).
 *
 * Why native: the WebView/CapacitorHttp request API returns whole bodies only, and the OAuth token must never
 * cross the JS bridge (Invariant 4). JS therefore sends NO url and NO token: it names a game id (or the
 * account event stream) and this plugin builds the request itself, reading the token from [SecureStore].
 *
 * Security policy (see [LichessStreamPolicy]): host is fixed to https://lichess.org; the only paths ever
 * requested are /api/board/game/stream/{gameId} and /api/stream/event; redirects are not followed.
 *
 * Methods: open({gameId}) or open({events:true}) -> {id}; close({id}); closeAll().
 * Events (plugin listeners): "line" {id, line}, and exactly one "end" {id, reason, status} per stream where
 * reason is "closed" (close() or destroy), "eof" (server ended the stream: game over), "http" (non-200,
 * see status), "timeout" (no bytes, not even Lichess keep-alive blank lines, for 30 s) or "error".
 * Reconnecting is NOT done here: JS reopens the stream on "timeout"/"error"; Lichess then sends a fresh
 * gameFull, which is the resync point. One thread per stream; at most [MAX_STREAMS] streams.
 */
@CapacitorPlugin(name = "LichessStream")
class LichessStreamPlugin : Plugin() {
    private val streams = ConcurrentHashMap<String, StreamWorker>()
    private val nextId = AtomicInteger(1)

    @PluginMethod
    fun open(call: PluginCall) {
        val path = LichessStreamPolicy.pathFor(call.getString("gameId"), call.getBoolean("events") ?: false)
        if (path == null) {
            call.reject("expected a valid gameId or events:true", "BAD_ARGS")
            return
        }
        val expiry = SecureStore.get(context, LichessAuthPolicy.EXPIRY_KEY)
        val token = if (LichessAuthPolicy.usable(expiry, System.currentTimeMillis())) SecureStore.get(context, LichessStreamPolicy.TOKEN_KEY) else null
        if (token.isNullOrEmpty()) {
            call.reject("not signed in to Lichess", "NOT_SIGNED_IN")
            return
        }
        if (streams.size >= MAX_STREAMS) {
            call.reject("too many open streams", "TOO_MANY_STREAMS")
            return
        }
        val id = "s" + nextId.getAndIncrement()
        val worker = StreamWorker(id, path, token)
        streams[id] = worker
        // Resolve first so JS knows the id before the first "line" event can possibly arrive.
        call.resolve(JSObject().apply { put("id", id) })
        worker.start()
    }

    @PluginMethod
    fun close(call: PluginCall) {
        val id = call.getString("id")
        if (id == null) {
            call.reject("id is required", "BAD_ARGS")
            return
        }
        streams.remove(id)?.close()
        call.resolve()
    }

    @PluginMethod
    fun closeAll(call: PluginCall) {
        closeAllStreams()
        call.resolve()
    }

    override fun handleOnDestroy() {
        closeAllStreams()
    }

    private fun closeAllStreams() {
        val all = ArrayList(streams.values)
        streams.clear()
        for (w in all) w.close()
    }

    private fun emit(event: String, data: JSObject) {
        notifyListeners(event, data)
    }

    private inner class StreamWorker(
        private val streamId: String,
        private val path: String,
        private val token: String,
    ) : Thread("GMF-LichessStream-$streamId") {  // not "id": Thread.getId() would clash
        @Volatile private var closed = false
        @Volatile private var conn: HttpURLConnection? = null

        init {
            isDaemon = true
        }

        fun close() {
            closed = true
            conn?.disconnect() // unblocks a pending read with an IOException
        }

        override fun run() {
            var reason = "eof"
            var status = 0
            try {
                val c = URL(LichessStreamPolicy.HOST + path).openConnection() as HttpURLConnection
                conn = c
                c.connectTimeout = CONNECT_TIMEOUT_MS
                c.readTimeout = READ_TIMEOUT_MS
                c.instanceFollowRedirects = false
                c.setRequestProperty("Accept", "application/x-ndjson")
                c.setRequestProperty("Accept-Encoding", "identity") // NDJSON must stream line by line: no gzip buffering
                c.setRequestProperty("User-Agent", "Chess Instinct/" + BuildConfig.VERSION_NAME + " (Android)")
                c.setRequestProperty("Authorization", "Bearer $token")
                if (closed) {
                    reason = "closed"
                } else {
                    status = c.responseCode
                    if (status != HttpURLConnection.HTTP_OK) {
                        reason = "http"
                    } else {
                        BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8)).use { reader ->
                            while (!closed) {
                                val line = reader.readLine() ?: break
                                if (line.isNotBlank()) {
                                    emit("line", JSObject().apply {
                                        put("id", streamId)
                                        put("line", line)
                                    })
                                }
                            }
                        }
                        if (closed) reason = "closed"
                    }
                }
            } catch (e: SocketTimeoutException) {
                reason = if (closed) "closed" else "timeout"
            } catch (e: IOException) {
                reason = if (closed) "closed" else "error"
            } finally {
                conn?.disconnect()
                streams.remove(streamId, this)
                // Never log the token, the URL query or any stream content.
                Log.i(TAG, "stream $streamId ended: $reason")
                emit("end", JSObject().apply {
                    put("id", streamId)
                    put("reason", reason)
                    put("status", status)
                })
            }
        }
    }

    companion object {
        private const val TAG = "GMF-LichessStream"
        private const val CONNECT_TIMEOUT_MS = 20_000
        private const val READ_TIMEOUT_MS = 30_000
        private const val MAX_STREAMS = 4
    }
}

/** Pure request policy for [LichessStreamPlugin] (unit/instrumented-testable without a network). */
object LichessStreamPolicy {
    const val HOST = "https://lichess.org"
    const val TOKEN_KEY = "lichess_token"
    const val EVENTS_PATH = "/api/stream/event"
    val GAME_ID = Regex("^[A-Za-z0-9]{8,12}$")

    /** The only request path a stream may use, or null when the arguments are not acceptable. */
    fun pathFor(gameId: String?, events: Boolean): String? = when {
        events && gameId == null -> EVENTS_PATH
        !events && gameId != null && GAME_ID.matches(gameId) -> "/api/board/game/stream/$gameId"
        else -> null
    }
}
