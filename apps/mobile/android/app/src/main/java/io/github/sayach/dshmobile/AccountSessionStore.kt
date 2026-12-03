package io.github.sayach.dshmobile

import android.content.Context
import java.util.UUID

private const val ACCOUNT_KEY_ALIAS = "mauwork_account_v1"
private const val IDENTITY_PREFERENCES = "mauwork_account_identity"
private const val IDENTITY_KEY = "phoneDeviceId"

/**
 * Persists the account access token in a Keystore-backed encrypted slot.
 *
 * Logging out clears only this slot; paired-computer credentials live in their
 * own stores and survive an account logout by design.
 */
internal class AccountSessionStore(
    private val preferences: CredentialPreferences,
    private val encryption: CredentialEncryption,
) {
    /** @param context - application context that owns the encrypted preferences. */
    constructor(context: Context) : this(
        AndroidCredentialPreferences(context, "mauwork_account"),
        AndroidCredentialEncryption,
    )

    @Synchronized
    fun load(): AccountSession? = (read() as? CredentialRead.Loaded)?.value

    /** An unreadable slot stays distinct from a signed-out slot so login does not overwrite it. */
    @Synchronized
    fun read(): CredentialRead<AccountSession> {
        val (encrypted, iv) = try {
            preferences.string("session") to preferences.string("sessionIv")
        } catch (_: Exception) {
            return CredentialRead.Unreadable
        }
        if (encrypted == null && iv == null) return CredentialRead.Absent
        if (encrypted.isNullOrBlank() || iv.isNullOrBlank()) return CredentialRead.Unreadable
        val plaintext = runCatching { encryption.decrypt(encrypted, iv, ACCOUNT_KEY_ALIAS) }.getOrNull()
            ?: return CredentialRead.Unreadable
        return decode(plaintext)?.let { CredentialRead.Loaded(it) } ?: CredentialRead.Unreadable
    }

    @Synchronized
    fun save(session: AccountSession) {
        if (read() == CredentialRead.Unreadable) throw CredentialStorageUnavailable()
        val plaintext = listOf(
            session.accessToken,
            session.user.userId,
            session.user.maskedPhone,
            session.user.nickname,
        ).joinToString("\n")
        try {
            val encrypted = encryption.encrypt(plaintext, ACCOUNT_KEY_ALIAS, allowNewKey = true)
            preferences.write(strings = mapOf("session" to encrypted.payload, "sessionIv" to encrypted.iv))
        } catch (error: Exception) {
            throw CredentialStorageUnavailable(error)
        }
    }

    @Synchronized
    fun clear() {
        try {
            preferences.clear()
        } catch (error: Exception) {
            throw CredentialStorageUnavailable(error)
        }
    }

    private fun decode(plaintext: String): AccountSession? = try {
        val fields = plaintext.split('\n')
        val token = fields.getOrNull(0).orEmpty()
        val userId = fields.getOrNull(1).orEmpty()
        if (fields.size != 4 || token.isEmpty() || token.length > 4_096 || userId.isEmpty()) null
        else AccountSession(
            accessToken = token,
            user = AccountUser(
                userId = userId,
                // Earlier builds stored the JSON-null artifact; normalize on read too.
                maskedPhone = accountProfileText(fields[2]),
                nickname = accountProfileText(fields[3]),
            ),
        )
    } catch (_: Exception) {
        null
    }
}

/**
 * Stable local identity for directory requests.
 *
 * The id is a random UUID, not a hardware identifier; it is not secret and is
 * sent as `x-device-id` and in pairing requests.
 */
internal object PhoneIdentity {
    /**
     * Return the persisted phone device id, creating it on first use.
     *
     * @param context - application context.
     * @returns the stable UUID used on the wire.
     */
    fun deviceId(context: Context): String {
        val preferences = context.getSharedPreferences(IDENTITY_PREFERENCES, Context.MODE_PRIVATE)
        val existing = preferences.getString(IDENTITY_KEY, null)
        if (existing != null && existing.isNotEmpty()) return existing
        val created = UUID.randomUUID().toString()
        preferences.edit().putString(IDENTITY_KEY, created).commit()
        return created
    }
}
