package org.grandmasterforge.app.qa

import com.getcapacitor.BridgeActivity
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.grandmasterforge.app.BuildConfig

internal fun BridgeActivity.registerQaFixture() {
    if (BuildConfig.CHESS_BOY_QA_FIXTURE) registerPlugin(ChessBoyQaFixturePlugin::class.java)
}

@CapacitorPlugin(name = "ChessBoyQaFixture")
class ChessBoyQaFixturePlugin : Plugin() {
    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(JSObject().apply { put("enabled", BuildConfig.CHESS_BOY_QA_FIXTURE) })
    }
}
