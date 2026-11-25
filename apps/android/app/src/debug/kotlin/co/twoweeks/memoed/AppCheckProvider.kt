package co.twoweeks.memoed

import com.google.firebase.appcheck.AppCheckProviderFactory
import com.google.firebase.appcheck.debug.DebugAppCheckProviderFactory

/**
 * Debug builds attest with the App Check debug provider. The SDK creates a debug secret on first use and logs it
 * (tag DebugAppCheckProvider); a token is issued only after that secret is registered for this app in the Firebase
 * console. Sideloaded builds cannot pass Play Integrity, so this is the provider the demo devices use.
 */
internal fun memoedAppCheckProviderFactory(): AppCheckProviderFactory = DebugAppCheckProviderFactory.getInstance()

internal const val MEMOED_APP_CHECK_PROVIDER = "debug"
