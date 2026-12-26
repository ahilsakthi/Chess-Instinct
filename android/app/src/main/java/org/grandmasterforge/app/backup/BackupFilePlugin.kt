package org.grandmasterforge.app.backup

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import org.grandmasterforge.app.R
import org.grandmasterforge.app.numberLong
import org.grandmasterforge.app.numberInt
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Backup file export/restore without extra npm dependencies (FR-DATA-01, Invariant 1):
 *  - saveAs(): Storage Access Framework "Create document" — the player picks any location,
 *    including Google Drive, which appears as a document provider.
 *  - share(): Android share sheet (ACTION_SEND) with a FileProvider URI from cache/share/.
 *  - pick(): SAF "Open document" to choose a backup file for restore.
 * The file bytes cross the bridge as Base64. The caller (backup.ts) guarantees the payload never
 * contains the Lichess token.
 */
@CapacitorPlugin(name = "BackupFile")
class BackupFilePlugin : Plugin() {

    @Volatile private var pendingExport: File? = null
    private val pickerInFlight = AtomicBoolean(false)
    private val io = Executors.newSingleThreadExecutor()
    private data class Transfer(val file: File, val size: Long, val imported: Boolean = false)
    private val transfers = ConcurrentHashMap<String, Transfer>()
    private fun transferDir() = File(context.cacheDir, "backup_transfers").apply { mkdirs() }

    override fun load() {
        // Only owned cache copies are removed. User-selected SAF files are never deleted.
        transferDir().listFiles()?.forEach { it.delete() }
        File(context.cacheDir,"pending_export.bin").delete()
        pruneShared(false)
    }

    @PluginMethod fun beginTransfer(call: PluginCall) {
        val size = call.numberLong("size")
        if (size == null || !BackupTransferPolicy.validSize(size) || transfers.size >= 4) { call.reject("invalid file size or too many transfers", "BAD_ARGS"); return }
        val id = UUID.randomUUID().toString()
        try {
            val file = File(transferDir(), "$id.bin").apply { createNewFile() }
            transfers[id] = Transfer(file,size)
            call.resolve(JSObject().apply { put("id",id) })
        } catch (_: IOException) { call.reject("could not prepare file transfer", "IO_ERROR") }
    }

    @PluginMethod fun appendTransfer(call: PluginCall) {
        val entry = transfer(call) ?: return
        val offset = call.numberLong("offset") ?: -1
        val data = call.getString("data")
        if (entry.imported || data == null || data.length > ((BackupTransferPolicy.CHUNK_BYTES+2)/3)*4 || !Regex("^[A-Za-z0-9+/]*={0,2}$").matches(data)) { call.reject("invalid file chunk", "BAD_ARGS"); return }
        try {
            val bytes = Base64.decode(data,Base64.NO_WRAP)
            synchronized(entry) {
                if (!BackupTransferPolicy.validAppend(entry.size,entry.file.length(),offset,bytes.size)) { call.reject("invalid chunk offset", "BAD_ARGS"); return }
                entry.file.appendBytes(bytes)
            }
            call.resolve(JSObject().apply { put("nextOffset",offset+bytes.size) })
        } catch (_: Exception) { call.reject("could not append file chunk", "IO_ERROR") }
    }

    @PluginMethod fun readTransfer(call: PluginCall) {
        val entry = transfer(call) ?: return
        val offset = call.numberLong("offset") ?: -1
        val maxBytes = call.numberInt("maxBytes") ?: BackupTransferPolicy.CHUNK_BYTES
        if (!BackupTransferPolicy.validRead(entry.size,offset,maxBytes) || entry.file.length()!=entry.size) { call.reject("invalid chunk offset or incomplete file", "BAD_ARGS"); return }
        try {
            val bytes = ByteArray(minOf(maxBytes.toLong(),entry.size-offset).toInt())
            RandomAccessFile(entry.file,"r").use { file -> file.seek(offset); file.readFully(bytes) }
            call.resolve(JSObject().apply { put("data",Base64.encodeToString(bytes,Base64.NO_WRAP));put("nextOffset",offset+bytes.size);put("done",offset+bytes.size==entry.size) })
        } catch (_: IOException) { call.reject("could not read file chunk", "IO_ERROR") }
    }

    @PluginMethod fun releaseTransfer(call: PluginCall) {
        val id = call.getString("id") ?: ""
        val entry = transfers[id]
        if (entry?.file == pendingExport) { call.reject("the save picker is still open", "BUSY"); return }
        if (entry != null && entry.file.exists() && !entry.file.delete()) { call.reject("could not release file copy", "IO_ERROR"); return }
        transfers.remove(id)
        call.resolve()
    }

    @PluginMethod fun purgeCache(call: PluginCall) {
        if (pickerInFlight.get() || transfers.isNotEmpty()) { call.reject("a file transfer is still active", "BUSY"); return }
        val files = transferDir().listFiles().orEmpty().toList() + File(context.cacheDir,"pending_export.bin")
        val cleaned = files.all { !it.exists() || it.delete() }
        if (!pruneShared(true) || !cleaned) { call.reject("could not clear owned backup cache", "IO_ERROR"); return }
        call.resolve()
    }

    private fun transfer(call: PluginCall): Transfer? {
        val entry = transfers[call.getString("id") ?: ""]
        if (entry == null || !entry.file.isFile) { call.reject("file transfer is unavailable", "BAD_ARGS"); return null }
        return entry
    }

    private fun prepareExport(call: PluginCall): File? {
        val id = call.getString("transferId")
        if (id != null) {
            val entry = transfers[id]
            if (entry == null || entry.imported || entry.file.length()!=entry.size || !entry.file.isFile) { call.reject("file transfer is incomplete", "BAD_ARGS"); return null }
            return entry.file
        }
        val bytes = decodeOrReject(call) ?: return null
        return try { File(transferDir(),UUID.randomUUID().toString()+".bin").apply { writeBytes(bytes) } }
        catch (_: IOException) { call.reject("could not prepare file", "IO_ERROR"); null }
    }

    private fun pruneShared(all: Boolean): Boolean {
        val root = File(context.cacheDir,"share")
        val cutoff = System.currentTimeMillis()-24*60*60*1000L
        return root.listFiles().orEmpty().all { !(all || it.lastModified()<cutoff) || it.deleteRecursively() }
    }

    @PluginMethod
    fun saveAs(call: PluginCall) {
        val name = fileNameOrReject(call) ?: return
        if (!pickerInFlight.compareAndSet(false,true)) { call.reject("a file picker is already open", "BUSY"); return }
        val prepared = prepareExport(call)
        if (prepared == null) { pickerInFlight.set(false); return }
        val mime = call.getString("mimeType") ?: DEFAULT_MIME
        try {
            pendingExport = prepared
        } catch (e: IOException) {
            call.reject("could not prepare backup file", "IO_ERROR", e)
            pickerInFlight.set(false)
            return
        }
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mime
            putExtra(Intent.EXTRA_TITLE, name)
        }
        try { startActivityForResult(call, intent, "onSaveAsResult") }
        catch (_: Exception) { pendingExport=null;pickerInFlight.set(false);prepared.delete();call.reject("the save picker is unavailable", "NO_TARGET") }
    }

    @ActivityCallback
    fun onSaveAsResult(call: PluginCall?, result: ActivityResult) {
        val tmp = pendingExport
        pendingExport = null
        if (call == null) {
            tmp?.delete()
            pickerInFlight.set(false)
            return
        }
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null || tmp == null) {
            tmp?.delete()
            pickerInFlight.set(false)
            call.resolve(JSObject().apply { put("saved", false) })
            return
        }
        // The user has chosen a destination. Only the final write confirms a backup.
        call.getString("transferId")?.let { id ->
            notifyListeners("backupWriting", JSObject().apply { put("id", id) })
        }
        io.execute { try {
            val out = try {
                context.contentResolver.openOutputStream(uri, "wt")
            } catch (_: IllegalArgumentException) {
                context.contentResolver.openOutputStream(uri, "w")
            } ?: throw IOException("provider returned no stream")
            out.use { o -> tmp.inputStream().use { it.copyTo(o) } }
            call.resolve(JSObject().apply {
                put("saved", true)
                put("uri", uri.toString())
            })
        } catch (e: Exception) {
            call.reject("could not write the backup file", "IO_ERROR", e)
        } finally {
            tmp.delete()
            pickerInFlight.set(false)
        } }
    }

    @PluginMethod
    fun share(call: PluginCall) {
        val name = fileNameOrReject(call) ?: return
        val source = prepareExport(call) ?: return
        val mime = call.getString("mimeType") ?: DEFAULT_MIME
        try {
            pruneShared(false)
            val dir = File(File(context.cacheDir,"share"),UUID.randomUUID().toString()).apply { mkdirs() }
            val f = File(dir, name)
            source.inputStream().use { input -> f.outputStream().use { output -> input.copyTo(output,64*1024) } }
            if (call.getString("transferId") == null) source.delete()
            val uri: Uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", f)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = mime
                putExtra(Intent.EXTRA_STREAM, uri)
                clipData = ClipData.newRawUri(name, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(send, context.getString(R.string.backup_share_title))
            activity.runOnUiThread {
                try {
                    activity.startActivity(chooser)
                    call.resolve(JSObject().apply { put("shared", true) })
                } catch (e: Exception) {
                    call.reject("no app can receive the file", "NO_TARGET", e)
                }
            }
        } catch (e: IOException) {
            call.reject("could not prepare file", "IO_ERROR", e)
        }
    }

    @PluginMethod
    fun pick(call: PluginCall) {
        if (!pickerInFlight.compareAndSet(false,true)) { call.reject("a file picker is already open", "BUSY"); return }
        val types = call.getArray("mimeTypes")?.toList<String>()?.filterIsInstance<String>().orEmpty()
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            if (types.isNotEmpty()) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
        }
        try { startActivityForResult(call, intent, "onPickResult") }
        catch (_: Exception) { pickerInFlight.set(false);call.reject("the file picker is unavailable", "NO_TARGET") }
    }

    @ActivityCallback
    fun onPickResult(call: PluginCall?, result: ActivityResult) {
        if (call == null) { pickerInFlight.set(false); return }
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            pickerInFlight.set(false)
            call.resolve(JSObject().apply { put("cancelled", true) })
            return
        }
        if (call.getBoolean("staged") == true) {
            io.execute {
                val id = UUID.randomUUID().toString()
                val file = File(transferDir(),"$id.bin")
                try {
                    val name = displayName(uri)
                    context.contentResolver.openInputStream(uri)?.use { input ->
                        file.outputStream().use { output ->
                            val buffer = ByteArray(64*1024);var total=0L
                            while (true) { val n=input.read(buffer);if(n<0) break;total+=n;if(total>MAX_BYTES) throw IOException("file too large");output.write(buffer,0,n) }
                        }
                    } ?: throw IOException("provider returned no stream")
                    transfers[id] = Transfer(file,file.length(),true)
                    call.resolve(JSObject().apply { put("cancelled",false);put("name",name ?: org.json.JSONObject.NULL);put("size",file.length());put("transferId",id) })
                } catch (_: Exception) { file.delete(); call.reject("could not stage the selected file", "IO_ERROR") }
                finally { pickerInFlight.set(false) }
            }
            return
        }
        try {
            val name = displayName(uri)
            val bytes = context.contentResolver.openInputStream(uri)?.use { readCapped(it) }
                ?: throw IOException("provider returned no stream")
            call.resolve(JSObject().apply {
                put("cancelled", false)
                put("name", name ?: org.json.JSONObject.NULL)
                put("size", bytes.size)
                put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
            })
        } catch (e: Exception) {
            call.reject("could not read the selected file", "IO_ERROR", e)
        } finally { pickerInFlight.set(false) }
    }

    private fun displayName(uri: Uri): String? =
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }

    private fun readCapped(input: InputStream): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(64 * 1024)
        var total = 0L
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            total += n
            if (total > MAX_BYTES) throw IOException("file is larger than ${MAX_BYTES / (1024 * 1024)} MB")
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    private fun fileNameOrReject(call: PluginCall): String? {
        val name = call.getString("fileName")
        if (name == null || !SAFE_NAME.matches(name)) {
            call.reject("fileName must match ${SAFE_NAME.pattern}", "BAD_ARGS")
            return null
        }
        return name
    }

    private fun decodeOrReject(call: PluginCall): ByteArray? {
        val data = call.getString("data")
        if (data == null) {
            call.reject("data (base64) is required", "BAD_ARGS")
            return null
        }
        return try {
            if (data.length > (MAX_BYTES*4/3)+8) throw IllegalArgumentException("too large")
            Base64.decode(data, Base64.DEFAULT).also {
                if (it.size > MAX_BYTES) throw IllegalArgumentException("too large")
            }
        } catch (e: IllegalArgumentException) {
            call.reject("data is not valid base64 or is too large", "BAD_ARGS", e)
            null
        }
    }

    companion object {
        private const val DEFAULT_MIME = "application/octet-stream"
        private const val MAX_BYTES = 200L * 1024 * 1024
        private val SAFE_NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
    }
}
