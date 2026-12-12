package org.grandmasterforge.app.background

import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.grandmasterforge.app.numberLong
import org.grandmasterforge.app.secure.SecureStore
import org.grandmasterforge.app.numberInt
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.IOException

/**
 * JS control of the daily Lichess import and access to its staging files (see LichessSyncWorker for the design).
 */
@CapacitorPlugin(name = "LichessSync")
class LichessSyncPlugin : Plugin() {

    @PluginMethod
    fun configure(call: PluginCall) {
        val cfg = LichessSyncConfig.load(context)
        call.getString("username")?.let {
            if (!LichessSyncConfig.USERNAME.matches(it)) {
                call.reject("invalid Lichess username", "BAD_ARGS")
                return
            }
            cfg.username = it
        }
        call.getString("tokenKey")?.let {
            if (it != "lichess_token") {
                call.reject("invalid tokenKey", "BAD_ARGS")
                return
            }
            cfg.tokenKey = it
        }
        call.numberLong("sinceMs")?.let { cfg.sinceMs = it.coerceAtLeast(0L) }
        call.getBoolean("requireUnmetered")?.let { cfg.requireUnmetered = it }
        call.getBoolean("enabled")?.let { cfg.enabled = it }
        LichessSyncConfig.applySchedule(context)
        call.resolve(statusOf(cfg))
    }

    /** Sets the "since" cursor after JS has ingested games itself (e.g. the on-open import). */
    @PluginMethod
    fun setCursor(call: PluginCall) {
        val since = call.numberLong("sinceMs")
        if (since == null || since < 0) {
            call.reject("sinceMs is required", "BAD_ARGS")
            return
        }
        val cfg = LichessSyncConfig.load(context)
        if (since > cfg.sinceMs) cfg.sinceMs = since
        call.resolve(statusOf(cfg))
    }

    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(statusOf(LichessSyncConfig.load(context)))
    }

    @PluginMethod
    fun runNow(call: PluginCall) {
        LichessSyncConfig.runOnce(context)
        call.resolve()
    }

    @PluginMethod
    fun listStaged(call: PluginCall) {
        val files = LichessSyncConfig.stagingDir(context)
            .listFiles { f -> LichessSyncConfig.STAGED_NAME.matches(f.name) }
            ?.sortedBy { it.name }
            ?: emptyList()
        val arr = JSArray()
        for (f in files) {
            arr.put(JSObject().apply {
                put("name", f.name)
                put("bytes", f.length())
            })
        }
        call.resolve(JSObject().apply { put("files", arr) })
    }

    /**
     * Reads one page of a staged file (build guide M-10: no more single 25 MB string over the bridge).
     * Args: name, offset (byte offset from a previous page's nextOffset, default 0), maxBytes (soft page size,
     * default 1 MiB, clamped to 64 KiB..4 MiB; a page always ends on a line boundary).
     * Result: {ndjson, nextOffset, done}.
     */
    @PluginMethod
    fun readStaged(call: PluginCall) {
        val f = stagedFile(call) ?: return
        val offset = call.numberLong("offset") ?: 0L
        val maxBytes = (call.numberInt("maxBytes") ?: DEFAULT_PAGE_BYTES).coerceIn(MIN_PAGE_BYTES, MAX_PAGE_BYTES)
        if (offset < 0) {
            call.reject("offset must be >= 0", "BAD_ARGS")
            return
        }
        try {
            val out = ByteArrayOutputStream()
            var pos = offset
            FileInputStream(f).use { fis ->
                fis.channel.position(offset)
                val input = BufferedInputStream(fis, 64 * 1024)
                while (true) {
                    val b = input.read()
                    if (b < 0) break
                    out.write(b)
                    pos++
                    if (b == '\n'.code && out.size() >= maxBytes) break
                }
            }
            call.resolve(JSObject().apply {
                put("ndjson", out.toString("UTF-8"))
                put("nextOffset", pos)
                put("done", pos >= f.length())
            })
        } catch (e: IOException) {
            call.reject("could not read staged file", "IO_ERROR", e)
        }
    }

    @PluginMethod
    fun deleteStaged(call: PluginCall) {
        val f = stagedFile(call) ?: return
        if (!f.delete()) { call.reject("could not delete staged file", "IO_ERROR"); return }
        call.resolve()
    }

    /** Preserve invalid input privately for recovery; never log or send its contents. */
    @PluginMethod
    fun quarantineStaged(call: PluginCall) {
        val source = stagedFile(call) ?: return
        val dir = File(LichessSyncConfig.stagingDir(context), "quarantine").apply { mkdirs() }
        val target = File(dir, source.name)
        val part = File(dir, source.name + ".part")
        try {
            source.inputStream().use { input -> part.outputStream().use { output -> input.copyTo(output, 64 * 1024) } }
            if (target.exists() && !target.delete()) throw IOException("quarantine replacement failed")
            if (!part.renameTo(target)) throw IOException("quarantine finalization failed")
            call.resolve()
        } catch (_: IOException) { part.delete(); call.reject("could not preserve invalid staged input", "IO_ERROR") }
    }

    /** FR-DATA-03: stop the job and forget every Lichess sync setting and staged file. */
    @PluginMethod
    fun reset(call: PluginCall) {
        val cfg = LichessSyncConfig.load(context)
        cfg.clearAll()
        LichessSyncConfig.applySchedule(context)
        LichessSyncConfig.stagingDir(context).listFiles()?.forEach { file ->
            if (file.isDirectory && file.name == "quarantine") file.listFiles()?.forEach { it.delete() }
            file.delete()
        }
        call.resolve()
    }

    private companion object {
        const val DEFAULT_PAGE_BYTES = 1024 * 1024
        const val MIN_PAGE_BYTES = 64 * 1024
        const val MAX_PAGE_BYTES = 4 * 1024 * 1024
    }

    private fun stagedFile(call: PluginCall): File? {
        val name = call.getString("name")
        if (name == null || !LichessSyncConfig.STAGED_NAME.matches(name)) {
            call.reject("invalid staged file name", "BAD_ARGS")
            return null
        }
        val f = File(LichessSyncConfig.stagingDir(context), name)
        if (!f.isFile) {
            call.reject("staged file not found", "NOT_FOUND")
            return null
        }
        return f
    }

    private fun statusOf(cfg: LichessSyncConfig) = JSObject().apply {
        put("enabled", cfg.enabled)
        put("username", cfg.username ?: JSONObject.NULL)
        put("sinceMs", cfg.sinceMs)
        put("requireUnmetered", cfg.requireUnmetered)
        put("lastRunAt", if (cfg.lastRunAt > 0) cfg.lastRunAt else JSONObject.NULL)
        put("lastResult", cfg.lastResult ?: JSONObject.NULL)
        put("lastGameCount", cfg.lastGameCount)
    }
}
