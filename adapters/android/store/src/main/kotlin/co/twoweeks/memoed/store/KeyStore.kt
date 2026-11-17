package co.twoweeks.memoed.store

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore as JavaKeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

class StoreException(val code: String) : IllegalStateException(code)
internal fun requireStore(condition: Boolean, code: String) { if (!condition) throw StoreException(code) }

/** Android Keystore key material never leaves its provider. A missing key is
 * generated only for a new Store or explicit rotation, never after restore. */
interface StoreKeyProvider {
    fun key(version: Int,create: Boolean): SecretKey
    fun deleteVersion(version: Int)
}
class KeyStore(private val namespace: String) : StoreKeyProvider {
    private fun alias(version: Int) = "$namespace.v$version"
    @Synchronized override fun key(version: Int, create: Boolean): SecretKey {
        val ks = JavaKeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(alias(version),null) as? SecretKey)?.let { return it }
        requireStore(create,"KEY_MISSING")
        val spec = KeyGenParameterSpec.Builder(alias(version),KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setRandomizedEncryptionRequired(true)
        // Android 12–14 have documented unlocked-device key lifecycle issues.
        // Use the restriction on Android 15+; earlier host protection remains
        // app-private storage + Keystore and is separately reported.
        if (Build.VERSION.SDK_INT >= 35) spec.setUnlockedDeviceRequired(true)
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore").apply { init(spec.build()) }.generateKey()
    }
    @Synchronized override fun deleteVersion(version: Int) {
        JavaKeyStore.getInstance("AndroidKeyStore").apply { load(null); deleteEntry(alias(version)) }
    }
}
