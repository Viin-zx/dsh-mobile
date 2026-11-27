package io.github.sayach.dshmobile

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** One device token issued for a single origin of one computer. */
internal data class DirectoryOriginToken(val token: String, val savedAt: Long)

/**
 * Locally remembered account-directory connection (plan §12.2).
 *
 * The fingerprint is the TLS identity last reported by the backend. Tokens are
 * per origin because a credential is bound to the exact Origin it was issued
 * for; an address change therefore pairs again instead of reusing a stale token.
 */
internal data class DirectoryConnectionRecord(
    val hostDeviceId: String,
    val name: String,
    val fingerprint: String,
    val instanceId: String?,
    val tokens: Map<String, DirectoryOriginToken>,
    val lastConnectedAt: Long?,
) {
    /** The stored token for one origin, when it was saved for that exact address. */
    fun tokenFor(origin: GatewayOrigin): DirectoryOriginToken? = tokens[origin.serialized]
}

/** Keystore-encrypted rows keyed by the backend computer id; account logout keeps them. */
internal class DirectoryConnectionStore(
    private val preferences: CredentialPreferences,
    private val encryption: CredentialEncryption,
) {
    constructor(context: Context) : this(
        AndroidCredentialPreferences(context, PREFERENCES_NAME),
        AndroidCredentialEncryption,
    )

    @Synchronized
    fun load(): List<DirectoryConnectionRecord> = when (val current = read()) {
        CredentialRead.Absent -> emptyList()
        CredentialRead.Unreadable -> emptyList()
        is CredentialRead.Loaded -> current.value
    }

    /** An unreadable slot is never treated as absent, so a write cannot overwrite it. */
    @Synchronized
    fun read(): CredentialRead<List<DirectoryConnectionRecord>> {
        val (payload, iv) = try {
            preferences.string(PAYLOAD_KEY) to preferences.string(IV_KEY)
        } catch (_: Exception) {
            return CredentialRead.Unreadable
        }
        if (payload == null && iv == null) return CredentialRead.Absent
        if (payload.isNullOrBlank() || iv.isNullOrBlank()) return CredentialRead.Unreadable
        val plaintext = runCatching { encryption.decrypt(payload, iv, KEY_ALIAS) }.getOrNull()
            ?: return CredentialRead.Unreadable
        return decode(plaintext)?.let { CredentialRead.Loaded(it) } ?: CredentialRead.Unreadable
    }

    /** Insert or replace one row identified by the backend computer id. */
    @Synchronized
    fun upsert(record: DirectoryConnectionRecord): DirectoryConnectionRecord {
        val rows = rowsForMutation().toMutableList()
        val index = rows.indexOfFirst { it.hostDeviceId == record.hostDeviceId }
        if (index >= 0) rows[index] = record else rows += record
        save(rows)
        return record
    }

    /** Apply one transform to an existing row; an absent row is left untouched. */
    @Synchronized
    fun update(
        hostDeviceId: String,
        transform: (DirectoryConnectionRecord) -> DirectoryConnectionRecord,
    ): DirectoryConnectionRecord? {
        val rows = rowsForMutation().toMutableList()
        val index = rows.indexOfFirst { it.hostDeviceId == hostDeviceId }
        if (index < 0) return null
        val updated = transform(rows[index])
        rows[index] = updated
        save(rows)
        return updated
    }

    /** Remove one computer's row, including every stored origin token. */
    @Synchronized
    fun remove(hostDeviceId: String): Boolean {
        val rows = rowsForMutation().toMutableList()
        val removed = rows.removeIf { it.hostDeviceId == hostDeviceId }
        if (!removed) return false
        save(rows)
        return true
    }

    /** Remove every row and the encryption key. */
    @Synchronized
    fun clear() {
        try {
            preferences.clear()
        } catch (error: Exception) {
            throw CredentialStorageUnavailable(error)
        }
        runCatching { encryption.deleteKey(KEY_ALIAS) }
    }

    private fun rowsForMutation(): List<DirectoryConnectionRecord> = when (val current = read()) {
        CredentialRead.Absent -> emptyList()
        CredentialRead.Unreadable -> throw CredentialStorageUnavailable()
        is CredentialRead.Loaded -> current.value
    }

    private fun save(rows: List<DirectoryConnectionRecord>) {
        if (rows.size > MAX_ROWS) throw CredentialStorageUnavailable()
        val array = JSONArray()
        rows.forEach { row ->
            require(valid(row)) { "invalid directory connection record" }
            array.put(encode(row))
        }
        try {
            val encrypted = encryption.encrypt(
                array.toString(),
                KEY_ALIAS,
                allowNewKey = preferences.string(PAYLOAD_KEY) == null && preferences.string(IV_KEY) == null,
            )
            preferences.write(strings = mapOf(PAYLOAD_KEY to encrypted.payload, IV_KEY to encrypted.iv))
        } catch (error: Exception) {
            throw CredentialStorageUnavailable(error)
        }
    }

    private fun decode(plaintext: String): List<DirectoryConnectionRecord>? {
        val array = runCatching { JSONArray(plaintext) }.getOrNull() ?: return null
        val rows = mutableListOf<DirectoryConnectionRecord>()
        for (index in 0 until array.length()) {
            rows += parse(array.optJSONObject(index)) ?: return null
        }
        if (rows.size > MAX_ROWS || rows.distinctBy { it.hostDeviceId }.size != rows.size) return null
        return rows
    }

    private fun parse(value: JSONObject?): DirectoryConnectionRecord? {
        if (value == null || value.optInt("version", -1) != 1) return null
        val hostDeviceId = value.optString("hostDeviceId")
        val name = value.optString("name")
        val fingerprint = DirectoryConnectPolicy.fingerprint(value.optString("fingerprint"))
        val instanceId = value.optString("instanceId").takeUnless { it.isEmpty() }
        val tokens = value.optJSONObject("tokens") ?: JSONObject()
        val parsedTokens = buildMap {
            tokens.keys().forEach { origin ->
                val entry = tokens.optJSONObject(origin) ?: return null
                val token = entry.optString("token")
                val savedAt = entry.optLong("savedAt", -1L)
                val canonical = GatewayOrigin.parse(origin)?.serialized ?: return null
                if (!TOKEN.matches(token) || savedAt <= 0L) return null
                put(canonical, DirectoryOriginToken(token, savedAt))
            }
        }
        val record = DirectoryConnectionRecord(
            hostDeviceId = hostDeviceId,
            name = name,
            fingerprint = fingerprint ?: return null,
            instanceId = instanceId,
            tokens = parsedTokens,
            lastConnectedAt = value.optLong("lastConnectedAt", -1L).takeIf { it > 0L },
        )
        return record.takeIf(::valid)
    }

    private fun encode(row: DirectoryConnectionRecord): JSONObject = JSONObject().apply {
        put("version", 1)
        put("hostDeviceId", row.hostDeviceId)
        put("name", row.name)
        put("fingerprint", row.fingerprint)
        if (row.instanceId != null) put("instanceId", row.instanceId)
        put("tokens", JSONObject().apply {
            row.tokens.forEach { (origin, entry) ->
                put(origin, JSONObject().put("token", entry.token).put("savedAt", entry.savedAt))
            }
        })
        if (row.lastConnectedAt != null) put("lastConnectedAt", row.lastConnectedAt)
    }

    private fun valid(row: DirectoryConnectionRecord): Boolean =
        HOST_DEVICE_ID.matches(row.hostDeviceId)
            && row.name.isNotEmpty() && row.name.length <= MAX_NAME_CHARS
            && !CONTROL_CHARS.containsMatchIn(row.name)
            && DirectoryConnectPolicy.fingerprint(row.fingerprint) == row.fingerprint
            && (row.instanceId == null || INSTANCE_ID.matches(row.instanceId))
            && (row.lastConnectedAt == null || row.lastConnectedAt > 0L)
            && row.tokens.all { (origin, entry) ->
                GatewayOrigin.parse(origin)?.serialized == origin &&
                    TOKEN.matches(entry.token) && entry.savedAt > 0L
            }

    private companion object {
        const val PREFERENCES_NAME = "mauwork_directory_connections"
        const val PAYLOAD_KEY = "payload"
        const val IV_KEY = "iv"
        const val KEY_ALIAS = "mauwork_directory_connections_v1"
        const val MAX_ROWS = 64
        const val MAX_NAME_CHARS = 64
        val HOST_DEVICE_ID = Regex("^[A-Za-z0-9_-]{1,128}$")
        val INSTANCE_ID = Regex("^[a-f0-9]{64}$")
        val TOKEN = Regex("^[A-Za-z0-9_-]{43}$")
        val CONTROL_CHARS = Regex("[\\u0000-\\u001f\\u007f]")
    }
}
