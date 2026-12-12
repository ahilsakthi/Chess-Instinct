package org.grandmasterforge.app.puzzles

import android.net.http.HttpEngine
import android.net.http.HttpException
import android.net.http.UrlRequest
import android.net.http.UrlResponseInfo
import android.util.Base64
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

@CapacitorPlugin(name = "PuzzlePackDownload")
class PuzzlePackDownloadPlugin : Plugin() {
    // Direct UrlRequest uses a private engine and never consults Capacitor's process-global Java CookieHandler.
    private val engine = lazy {
        HttpEngine.Builder(context.applicationContext)
            .setEnableHttpCache(HttpEngine.Builder.HTTP_CACHE_DISABLED, 0)
            .setEnableQuic(false)
            .setEnableBrotli(false)
            .build()
    }
    private val active = AtomicBoolean(false)
    private val worker = Executors.newSingleThreadExecutor()
    private val callbacks = Executors.newSingleThreadExecutor()
    private val reader = PuzzlePackAssetReader(open = ::buildRequest)

    private fun buildRequest(plan: PackRequestPlan): PackRequestCall {
        val transfer = plan.transfer
        val builder = engine.value.newUrlRequestBuilder(plan.url, callbacks, object : UrlRequest.Callback {
            override fun onRedirectReceived(request: UrlRequest, info: UrlResponseInfo, newLocationUrl: String) {
                if (transfer.redirect(newLocationUrl)) request.followRedirect() else request.cancel()
            }

            override fun onResponseStarted(request: UrlRequest, info: UrlResponseInfo) {
                val chunk = transfer.response(info.url, info.httpStatusCode, info.headers.asList.map { it.key to it.value })
                if (chunk != null) request.read(chunk) else request.cancel()
            }

            override fun onReadCompleted(request: UrlRequest, info: UrlResponseInfo, byteBuffer: ByteBuffer) {
                val next = transfer.received(byteBuffer)
                if (next != null) request.read(next) else request.cancel()
            }

            override fun onSucceeded(request: UrlRequest, info: UrlResponseInfo) { transfer.succeeded(info.url) }
            override fun onCanceled(request: UrlRequest, info: UrlResponseInfo?) { transfer.cancelled() }
            override fun onFailed(request: UrlRequest, info: UrlResponseInfo?, error: HttpException) { transfer.failed() }
        }).setHttpMethod("GET").setCacheDisabled(true)
        plan.headers.forEach { (name, value) -> builder.addHeader(name, value) }
        val request = builder.build()
        return PackRequestCall(request::start, request::cancel)
    }

    @PluginMethod
    fun readAsset(call: PluginCall) {
        val rawLimit = (call.data.opt("maxBytes") as? Number)?.toDouble()
        val limit = rawLimit?.takeIf { it.isFinite() && it == it.toInt().toDouble() }?.toInt()
        val request = call.getString("url")?.let { if (limit != null) PuzzlePackDownloadPolicy.request(it, limit) else null }
        if (request == null) { call.reject("Invalid puzzle pack download request."); return }
        if (!active.compareAndSet(false, true)) { call.reject("A puzzle pack download is already in progress."); return }
        try {
            worker.execute {
                val response = try {
                    val asset = reader.read(request)
                    JSObject().apply {
                        put("found", asset != null)
                        if (asset != null) {
                            put("data", Base64.encodeToString(asset.bytes, Base64.NO_WRAP))
                            put("finalUrl", asset.finalUrl)
                        }
                    }
                } catch (_: Exception) {
                    null
                } finally { active.set(false) }
                if (response != null) call.resolve(response) else call.reject("The puzzle pack download failed.")
            }
        } catch (_: RejectedExecutionException) {
            active.set(false)
            call.reject("The puzzle pack download failed.")
        }
    }

    override fun handleOnDestroy() {
        val started = active.get() || engine.isInitialized()
        worker.shutdownNow()
        if (started) Thread {
            try {
                if (worker.awaitTermination(5, TimeUnit.SECONDS) && engine.isInitialized()) engine.value.shutdown()
            } catch (_: IllegalStateException) {
                Log.w("PuzzlePackDownload", "A cancelled puzzle pack request is still closing.")
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            } finally { callbacks.shutdownNow() }
        }.start() else callbacks.shutdownNow()
        super.handleOnDestroy()
    }
}
