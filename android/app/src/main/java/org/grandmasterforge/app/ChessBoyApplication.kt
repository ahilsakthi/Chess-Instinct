package org.grandmasterforge.app

import android.app.Application
import androidx.work.Configuration

/** Background jobs and the Lichess scheduler both use WorkManager.getInstance(context). */
class ChessBoyApplication : Application(), Configuration.Provider {
    override val workManagerConfiguration: Configuration by lazy { Configuration.Builder().build() }
}
