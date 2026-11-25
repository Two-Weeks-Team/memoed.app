package co.twoweeks.memoed

import android.app.Activity
import android.content.Context
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.GoogleAuthProvider
import com.google.firebase.auth.OAuthProvider
import org.json.JSONObject
import java.security.SecureRandom
import java.util.Base64

/** A signed-in account and the tokens a server request carries. */
internal data class ServerAccount(val uid: String, val credentials: MemoedServer.Credentials) {
    override fun toString() = "ServerAccount(uid=$uid, credentials=<redacted>)"
}

/** Supplies the current account for enrollment and Sync requests. */
internal fun interface ServerAccounts {
    suspend fun current(): ServerAccount
}

/**
 * Google sign-in through Credential Manager, then Firebase Auth with the Google ID token (D-11).
 *
 * The Web OAuth client (`serverClientId`) comes from the local `google-services.json` (build.gradle.kts puts it in
 * `default_web_client_id`). Firebase adds that client only after the Google provider is enabled for the project, so
 * until then every call fails closed with [Unavailable] `OAUTH_CLIENT_MISSING`; nothing falls back to another
 * provider or an anonymous account.
 */
internal class AccountSignIn(
    private val context: Context,
    private val firebase: () -> FirebaseApp? = { runCatching { FirebaseApp.getInstance() }.getOrNull() },
) : ServerAccounts {
    class Unavailable(val code: String) : IllegalStateException(code)

    sealed interface Status {
        data class SignedIn(val uid: String) : Status
        data object SignedOut : Status
        data class Unavailable(val code: String) : Status
    }

    /** The Web OAuth client ID, or null when the local Firebase config has none. */
    fun serverClientId(): String? {
        val id = context.resources.getIdentifier("default_web_client_id", "string", context.packageName)
        if (id == 0) return null
        return context.getString(id).takeIf { WEB_CLIENT.matches(it) }
    }

    fun status(): Status {
        val app = firebase() ?: return Status.Unavailable(FIREBASE_NOT_CONFIGURED)
        if (serverClientId() == null) return Status.Unavailable(OAUTH_CLIENT_MISSING)
        val user = FirebaseAuth.getInstance(app).currentUser ?: return Status.SignedOut
        return if (user.providerData.any { it.providerId == GoogleAuthProvider.PROVIDER_ID }) Status.SignedIn(user.uid)
            else Status.SignedOut
    }

    /**
     * Shows the Google account sheet and signs Firebase in; returns the Firebase UID.
     *
     * A fresh nonce binds the ID token to this request: the Google option carries its SHA-256 (hex), which Google
     * puts in the token's `nonce` claim; the token is checked for that claim here, and Firebase receives the raw
     * nonce and checks the claim again before it accepts the token.
     */
    suspend fun signIn(activity: Activity): String {
        val app = firebase() ?: throw Unavailable(FIREBASE_NOT_CONFIGURED)
        val clientId = serverClientId() ?: throw Unavailable(OAUTH_CLIENT_MISSING)
        val nonce = newNonce()
        val request = GetCredentialRequest.Builder()
            .addCredentialOption(GetSignInWithGoogleOption.Builder(clientId).setNonce(nonce.hashed).build())
            .build()
        val credential = CredentialManager.create(activity).getCredential(activity, request).credential
        check(credential is CustomCredential && credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL) {
            "GOOGLE_CREDENTIAL_UNEXPECTED"
        }
        val google = GoogleIdTokenCredential.createFrom(credential.data)
        check(nonceClaim(google.idToken) == nonce.hashed) { "GOOGLE_NONCE_MISMATCH" }
        val firebaseCredential = OAuthProvider.newCredentialBuilder(GoogleAuthProvider.PROVIDER_ID)
            .setIdTokenWithRawNonce(google.idToken, nonce.raw).build()
        val result = FirebaseAuth.getInstance(app).signInWithCredential(firebaseCredential).awaitMemoed()
        return checkNotNull(result.user).uid
    }

    /** The signed-in Google account's ID token and an App Check token from this build type's provider. */
    override suspend fun current(): ServerAccount {
        val app = firebase() ?: throw Unavailable(FIREBASE_NOT_CONFIGURED)
        if (serverClientId() == null) throw Unavailable(OAUTH_CLIENT_MISSING)
        val user = FirebaseAuth.getInstance(app).currentUser ?: throw Unavailable(SIGNED_OUT)
        if (user.providerData.none { it.providerId == GoogleAuthProvider.PROVIDER_ID }) throw Unavailable(SIGNED_OUT)
        val idToken = checkNotNull(user.getIdToken(false).awaitMemoed().token)
        val appCheck = MemoedAppCheck.of(app).getAppCheckToken(false).awaitMemoed().token
        check(FirebaseAuth.getInstance(app).currentUser?.uid == user.uid && idToken.isNotEmpty() && appCheck.isNotEmpty())
        return ServerAccount(user.uid, MemoedServer.Credentials(idToken, appCheck))
    }

    /**
     * Signs out after deleting this device's Sync data and device secrets ([forgetSyncAndSignOut]); the account cannot
     * be signed out here without that clean-up. Returns the device IDs revoked on the server ([revokeDevices]).
     */
    suspend fun signOut(sync: SyncContinuation, client: SyncClient, devices: SyncDeviceStore,
        revokeDevices: Boolean): List<String> = forgetSyncAndSignOut(sync, client, devices, revokeDevices, ::signOutAccount)

    private suspend fun signOutAccount() {
        firebase()?.let { FirebaseAuth.getInstance(it).signOut() }
        runCatching { CredentialManager.create(context).clearCredentialState(ClearCredentialStateRequest()) }
    }

    /** A sign-in nonce: [raw] goes to Firebase, [hashed] (lowercase hex SHA-256 of [raw]) to Google. */
    class Nonce(val raw: String, val hashed: String) {
        override fun toString() = "Nonce(<redacted>)"
    }

    companion object {
        fun newNonce(random: SecureRandom = SecureRandom()): Nonce {
            val raw = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32).also(random::nextBytes))
            return Nonce(raw, MemoedServer.sha256Hex(raw.encodeToByteArray()))
        }

        /** The `nonce` claim of an ID token (JWT payload, unverified; Firebase verifies the signature). */
        fun nonceClaim(idToken: String): String? = runCatching {
            val parts = idToken.split('.')
            check(parts.size == 3)
            JSONObject(Base64.getUrlDecoder().decode(parts[1].trimEnd('=')).decodeToString(throwOnInvalidSequence = true))
                .optString("nonce").ifEmpty { null }
        }.getOrNull()

        const val FIREBASE_NOT_CONFIGURED = "FIREBASE_NOT_CONFIGURED"
        const val OAUTH_CLIENT_MISSING = "OAUTH_CLIENT_MISSING"
        const val SIGNED_OUT = "SIGNED_OUT"
        private val WEB_CLIENT = Regex("[0-9]+-[0-9a-z]{32}\\.apps\\.googleusercontent\\.com")
    }
}
