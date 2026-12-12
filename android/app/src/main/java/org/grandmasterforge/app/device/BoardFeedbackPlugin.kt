package org.grandmasterforge.app.device

import android.view.HapticFeedbackConstants
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.grandmasterforge.app.AppVisibility

internal object BoardFeedbackPolicy {
    fun cue(kind: String?): Int? = when (kind) {
        "move" -> HapticFeedbackConstants.CLOCK_TICK
        "capture" -> HapticFeedbackConstants.CONTEXT_CLICK
        "check" -> HapticFeedbackConstants.REJECT
        "end" -> HapticFeedbackConstants.CONFIRM
        "low-clock" -> HapticFeedbackConstants.LONG_PRESS
        else -> null
    }

    fun mayPlay(foreground: Boolean, attached: Boolean, focused: Boolean): Boolean = foreground && attached && focused
}

/** Stock Android view feedback: no permission, dependency or override of system vibration settings. */
@CapacitorPlugin(name = "BoardFeedback")
class BoardFeedbackPlugin : Plugin() {
    @PluginMethod
    fun play(call: PluginCall) {
        val cue = BoardFeedbackPolicy.cue(call.getString("kind"))
        if (cue == null) { call.reject("Unknown board feedback cue."); return }
        activity.runOnUiThread {
            val view = activity.window.decorView
            // A queued bridge call can arrive after onPause; never vibrate in the background.
            val played = BoardFeedbackPolicy.mayPlay(AppVisibility.isForeground, view.isAttachedToWindow, view.hasWindowFocus()) && view.performHapticFeedback(cue)
            call.resolve(JSObject().apply { put("played", played) })
        }
    }
}
