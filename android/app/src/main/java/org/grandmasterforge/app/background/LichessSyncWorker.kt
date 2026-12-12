package org.grandmasterforge.app.background

import android.content.Context
import android.util.Log
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.grandmasterforge.app.AppVisibility
import org.grandmasterforge.app.BuildConfig
import org.grandmasterforge.app.secure.SecureStore
import org.grandmasterforge.app.lichess.LichessAuthPolicy
import org.json.JSONException
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * Daily background Lichess import (FR-LICH-02, BRD 5.2 "Game import").
 *
 * DESIGN (staging hand-off): the worker never touches SQLite. It downloads the player's new games as
 * NDJSON (GET lichess.org/api/games/user/{username}?since=...) into
 * files/lichess_staging/games-<epochMs>.ndjson (written as .part, then atomically renamed) and advances
 * its "since" cursor. The next time the app opens, JS (app/src/platform/syncStaging.ts) lists the staged
 * files, feeds each NDJSON line to the Lichess ingest code (idempotent on Lichess game id), and deletes the
 * file. Benefits: one writer to SQLite (the app), no schema logic duplicated in Kotlin, and an import that
 * survives the app being closed for days.
 *
 * Fair-use: when the app is in the foreground the worker does nothing, because JS then owns the single
 * global Lichess request queue (FR-LICH-06). HTTP 429 -> Result.retry() with >= 2 min exponential backoff.
 * The token (optional for public game export) is read from SecureStore and is never logged or staged.
 */
class LichessSyncWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    @Volatile private var activeConnection: HttpURLConnection? = null

    override fun onStopped() { activeConnection?.disconnect(); super.onStopped() }

    override fun doWork(): Result {
        val ctx = applicationContext
        val cfg = LichessSyncConfig.load(ctx)
        val username = cfg.username
        if (!cfg.enabled || username == null || !LichessSyncConfig.USERNAME.matches(username)) {
            return finish(cfg, "DISABLED", 0, Result.success())
        }
        if (AppVisibility.isForeground) return finish(cfg, "SKIPPED_APP_OPEN", 0, Result.success())

        val dir = LichessSyncConfig.stagingDir(ctx)
        deleteStaleParts(dir)
        val pending = dir.listFiles { f -> LichessSyncConfig.STAGED_NAME.matches(f.name) }?.size ?: 0
        if (pending >= MAX_PENDING_FILES) return finish(cfg, "SKIPPED_BACKLOG", 0, Result.success())

        val expiry = SecureStore.get(ctx, LichessAuthPolicy.EXPIRY_KEY)
        if (cfg.tokenKey != null && !LichessAuthPolicy.usable(expiry, System.currentTimeMillis())) return finish(cfg, "TOKEN_EXPIRED", 0, Result.success())
        val token = if (LichessAuthPolicy.usable(expiry, System.currentTimeMillis())) cfg.tokenKey?.takeIf { it == "lichess_token" }?.let { SecureStore.get(ctx, it) } else null
        val url = URL(
            API_BASE + "/api/games/user/" + URLEncoder.encode(username, "UTF-8") +
                "?" + LichessAuthPolicy.gamesQuery(cfg.sinceMs, (MAX_GAMES_PER_RUN + cfg.boundaryCount).coerceAtMost(1000)),
        )
        val conn = url.openConnection() as HttpURLConnection
        activeConnection = conn
        conn.connectTimeout = 20_000
        conn.readTimeout = 60_000
        conn.instanceFollowRedirects = false
        conn.setRequestProperty("Accept", "application/x-ndjson")
        conn.setRequestProperty("Accept-Encoding", "identity") // NDJSON must stream line by line: no gzip buffering
        conn.setRequestProperty("User-Agent", "Chess Instinct/" + BuildConfig.VERSION_NAME + " (Android)")
        if (!token.isNullOrEmpty()) conn.setRequestProperty("Authorization", "Bearer $token")
        try {
            if (isStopped) return Result.retry()
            val code = conn.responseCode
            return when {
                code == HttpURLConnection.HTTP_OK -> stage(cfg, dir, conn)
                code == 429 -> finish(cfg, "RATE_LIMITED", 0, Result.retry())
                code == HttpURLConnection.HTTP_UNAUTHORIZED -> finish(cfg, "UNAUTHORIZED", 0, Result.success())
                code == HttpURLConnection.HTTP_NOT_FOUND -> finish(cfg, "USER_NOT_FOUND", 0, Result.success())
                code >= 500 -> finish(cfg, "SERVER_$code", 0, retryOrGiveUp())
                else -> finish(cfg, "HTTP_$code", 0, Result.success())
            }
        } catch (e: IOException) {
            Log.w(TAG, "network error during Lichess sync: ${e.javaClass.simpleName}")
            return finish(cfg, "NETWORK_ERROR", 0, retryOrGiveUp())
        } finally {
            conn.disconnect()
            activeConnection = null
        }
    }

    private fun retryOrGiveUp(): Result = if (runAttemptCount < MAX_ATTEMPTS) Result.retry() else Result.success()

    /** Removes .part files left behind by a crashed/killed run (only old ones: another run may be active). */
    private fun deleteStaleParts(dir: File) {
        val cutoff = System.currentTimeMillis() - STALE_PART_AGE_MS
        dir.listFiles { f -> f.name.endsWith(".ndjson.part") && f.lastModified() < cutoff }
            ?.forEach { it.delete() }
    }

    @Throws(IOException::class)
    private fun stage(cfg: LichessSyncConfig, dir: File, conn: HttpURLConnection): Result {
        val now = System.currentTimeMillis()
        val part = File(dir, "games-$now.ndjson.part")
        var count = 0
        var bytes = 0L
        var maxCreatedAt = cfg.sinceMs - 1
        var boundaryCount = 0
        var retryAt = Long.MAX_VALUE
        var yielded = false
        var completed = false
        try {
            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                part.bufferedWriter(Charsets.UTF_8).use { out ->
                    while (!isStopped) {
                        // JS owns the single Lichess request queue while the app is open (FR-LICH-06):
                        // re-check during the download, not only at the start.
                        if (AppVisibility.isForeground) {
                            yielded = true
                            break
                        }
                        val line = reader.readLine() ?: break
                        if (line.isBlank()) continue
                        try {
                            val createdAt = JSONObject(line).optLong("createdAt", 0L)
                            if (createdAt <= 0) retryAt = cfg.sinceMs
                            if (createdAt > maxCreatedAt) { maxCreatedAt = createdAt; boundaryCount = 1 }
                            else if (createdAt == maxCreatedAt) boundaryCount++
                        } catch (_: JSONException) {
                            retryAt = cfg.sinceMs // preserve input for recoverable JS quarantine; do not skip its cursor
                        }
                        out.write(line)
                        out.write("\n")
                        count++
                        bytes += line.length + 1
                        if (bytes > MAX_BYTES_PER_RUN) break
                    }
                }
            }
            completed = true
        } finally {
            if (!completed) part.delete() // IOException mid-download: never leave a partial file behind
        }
        if (isStopped) {
            part.delete()
            return Result.retry()
        }
        if (yielded) {
            part.delete()
            return finish(cfg, "SKIPPED_APP_OPEN", 0, Result.success())
        }
        if (count == 0) {
            part.delete()
            return finish(cfg, "NO_NEW_GAMES", 0, Result.success())
        }
        val staged = File(dir, "games-$now.ndjson")
        if (!part.renameTo(staged)) {
            part.delete()
            throw IOException("could not finalise staging file")
        }
        // Advance only after the file is safely in place; the next run continues after the newest game.
        // Monotonic: never move the cursor backwards (JS may have advanced it while this run was downloading).
        val next = maxOf(cfg.sinceMs, minOf(maxCreatedAt, retryAt))
        if (next >= cfg.sinceMs) { cfg.sinceMs = next; cfg.boundaryCount = if (next == maxCreatedAt) boundaryCount else 0 }
        return finish(cfg, "STAGED", count, Result.success())
    }

    private fun finish(cfg: LichessSyncConfig, status: String, games: Int, result: Result): Result {
        cfg.lastRunAt = System.currentTimeMillis()
        cfg.lastResult = status
        cfg.lastGameCount = games
        return result
    }

    companion object {
        private const val TAG = "GMF-LichessSync"
        private const val API_BASE = "https://lichess.org"
        private const val MAX_GAMES_PER_RUN = 300
        private const val MAX_BYTES_PER_RUN = 25L * 1024 * 1024
        private const val MAX_PENDING_FILES = 30
        private const val MAX_ATTEMPTS = 3
        private const val STALE_PART_AGE_MS = 60L * 60 * 1000
    }
}
