package io.github.sayach.dshmobile

import java.security.KeyStore
import java.security.MessageDigest
import java.security.Signature
import java.util.Base64
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties

/** Non-exportable P-256 signing identity presented in redeem requests (plan §12.2). */
internal interface PhoneKeySigner {
    /** The base64url SPKI encoding of the phone public key. */
    fun publicKeyBase64Url(): String

    /** Sign the redeem payload with ECDSA P-256/SHA-256 and return the DER signature. */
    fun sign(payload: ByteArray): ByteArray
}

/** The redeem payload is fixed by the desktop contract: `sha256Hex(ticket)|phoneDeviceId|timestamp`. */
internal fun redeemPayload(ticket: String, phoneDeviceId: String, timestamp: Long): ByteArray =
    "${sha256Hex(ticket)}|$phoneDeviceId|$timestamp".toByteArray(Charsets.UTF_8)

/** Lowercase hex SHA-256 of the UTF-8 text. */
internal fun sha256Hex(text: String): String =
    MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
        .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }

/** Base64url without padding, the encoding both the backend and gateway expect. */
internal fun base64Url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

/** The phone model reported to the backend and shown in the desktop approval prompt. */
internal fun localPhoneName(): String {
    val raw = listOf(Build.MANUFACTURER, Build.MODEL).filter { it.isNotBlank() }.joinToString(" ").trim()
    val cleaned = raw.filter { it.code >= 0x20 && it.code != 0x7f }.take(64)
    return cleaned.ifEmpty { "Android" }
}

/** Keystore-backed implementation; the private key never leaves Android Keystore. */
internal class AndroidPhoneKeySigner : PhoneKeySigner {
    @Synchronized
    override fun publicKeyBase64Url(): String = base64Url(publicKey().encoded)

    @Synchronized
    override fun sign(payload: ByteArray): ByteArray {
        val key = KeyStore.getInstance(KEYSTORE).apply { load(null) }.getKey(ALIAS, null) as? java.security.PrivateKey
            ?: throw PhoneKeyUnavailable()
        return try {
            Signature.getInstance("SHA256withECDSA").run {
                initSign(key)
                update(payload)
                sign()
            }
        } catch (error: Exception) {
            throw PhoneKeyUnavailable(error)
        }
    }

    private fun publicKey(): java.security.PublicKey {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        val existing = store.getCertificate(ALIAS)?.publicKey
        if (existing != null) return existing
        if (store.containsAlias(ALIAS)) throw PhoneKeyUnavailable()
        return try {
            val generator = java.security.KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE)
            generator.initialize(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .build(),
            )
            generator.generateKeyPair().public
        } catch (error: Exception) {
            throw PhoneKeyUnavailable(error)
        }
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "mauwork-phone-key"
    }
}

/** The phone signing key is absent or the Keystore refused an operation. */
internal class PhoneKeyUnavailable(cause: Throwable? = null) : IllegalStateException("phone_key_unavailable", cause)
