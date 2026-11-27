package io.github.sayach.dshmobile

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

private class DirectoryTestPreferences : CredentialPreferences {
    val strings = linkedMapOf<String, String>()
    override fun string(key: String): String? = strings[key]
    override fun boolean(key: String): Boolean = false
    override fun write(strings: Map<String, String>, booleans: Map<String, Boolean>) {
        this.strings.putAll(strings)
    }
    override fun clear() {
        strings.clear()
    }
}

private class DirectoryTestEncryption : CredentialEncryption {
    var failDecrypt = false
    private val aliases = mutableSetOf<String>()
    override fun decrypt(payload: String, iv: String, alias: String): String {
        if (failDecrypt) throw CredentialStorageUnavailable()
        return String(Base64.getDecoder().decode(payload), Charsets.UTF_8)
    }
    override fun encrypt(plaintext: String, alias: String, allowNewKey: Boolean): EncryptedCredential {
        aliases.add(alias)
        return EncryptedCredential(Base64.getEncoder().encodeToString(plaintext.toByteArray(Charsets.UTF_8)), "iv")
    }
    override fun deleteKey(alias: String) {
        aliases.remove(alias)
    }
}

class DirectoryConnectionStoreTest {
    private val origin = GatewayOrigin.parse("https://10.0.0.5")!!
    private val otherOrigin = GatewayOrigin.parse("https://relay.example.com")!!
    private val fingerprint = "ab".repeat(32)
    private val token = "T".repeat(43)
    private val otherToken = "U".repeat(43)

    @Test
    fun roundTripsRowsWithPerOriginTokens() {
        val store = newStore()
        val record = record(
            tokens = linkedMapOf(
                origin.serialized to DirectoryOriginToken(token, 111L),
                otherOrigin.serialized to DirectoryOriginToken(otherToken, 222L),
            ),
        )

        assertEquals(CredentialRead.Absent, store.read())
        store.upsert(record)

        val loaded = store.load().single()
        assertEquals(record, loaded)
        assertEquals(token, loaded.tokenFor(origin)?.token)
        assertEquals(otherToken, loaded.tokenFor(otherOrigin)?.token)
        assertNull(loaded.tokenFor(GatewayOrigin.parse("https://10.0.0.5:8443")!!))
    }

    @Test
    fun upsertReplacesTheRowWithTheSameComputerId() {
        val store = newStore()
        store.upsert(record(name = "Desk"))
        store.upsert(record(name = "Studio"))

        assertEquals("Studio", store.load().single().name)
    }

    @Test
    fun updateEditsOneRowAndReportsAbsentRows() {
        val store = newStore()
        store.upsert(record(tokens = linkedMapOf(origin.serialized to DirectoryOriginToken(token, 111L))))

        val updated = store.update(DEVICE_ID) { row -> row.copy(tokens = row.tokens - origin.serialized) }

        assertEquals(emptyMap<String, DirectoryOriginToken>(), updated?.tokens)
        assertTrue(store.load().single().tokens.isEmpty())
        assertNull(store.update("missing", { it }))
        assertNull(store.load().single().tokenFor(origin))
    }

    @Test
    fun removeDeletesOnlyTheAddressedRow() {
        val store = newStore()
        store.upsert(record())
        store.upsert(record(hostDeviceId = "computer-2"))

        assertTrue(store.remove(DEVICE_ID))
        assertFalse(store.remove(DEVICE_ID))
        assertEquals(listOf("computer-2"), store.load().map { it.hostDeviceId })
    }

    @Test
    fun anUnreadableSlotIsNeverOverwritten() {
        val encryption = DirectoryTestEncryption()
        val store = DirectoryConnectionStore(DirectoryTestPreferences(), encryption)
        store.upsert(record())
        encryption.failDecrypt = true

        assertEquals(CredentialRead.Unreadable, store.read())
        assertThrows(CredentialStorageUnavailable::class.java) { store.upsert(record(name = "Other")) }
        assertEquals(CredentialRead.Unreadable, store.read())
    }

    @Test
    fun halfWrittenMalformedAndFutureRowsAreUnreadable() {
        val preferences = DirectoryTestPreferences()
        val encryption = DirectoryTestEncryption()
        val store = DirectoryConnectionStore(preferences, encryption)

        preferences.strings["payload"] = "payload"
        assertEquals(CredentialRead.Unreadable, store.read())

        preferences.strings.clear()
        preferences.strings["iv"] = "iv"
        assertEquals(CredentialRead.Unreadable, store.read())

        preferences.strings.clear()
        assertEquals(CredentialRead.Absent, store.read())

        preferences.strings.clear()
        inject(preferences, encryption, """[{"version":2,"hostDeviceId":"$DEVICE_ID"}]""")
        assertEquals(CredentialRead.Unreadable, store.read())

        preferences.strings.clear()
        inject(preferences, encryption, "not json")
        assertEquals(CredentialRead.Unreadable, store.read())
    }

    @Test
    fun invalidRowsAreRejectedBeforeTheSlotIsTouched() {
        val store = newStore()

        assertThrows(IllegalArgumentException::class.java) { store.upsert(record(name = "bad\u0000name")) }
        assertThrows(IllegalArgumentException::class.java) { store.upsert(record(fingerprint = "xyz")) }
        assertThrows(IllegalArgumentException::class.java) {
            store.upsert(record(tokens = linkedMapOf(origin.serialized to DirectoryOriginToken(token, 0L))))
        }
        assertThrows(IllegalArgumentException::class.java) {
            store.upsert(record(tokens = linkedMapOf(origin.serialized to DirectoryOriginToken("short", 1L))))
        }
        assertThrows(IllegalArgumentException::class.java) { store.upsert(record(hostDeviceId = "bad id")) }
        assertEquals(CredentialRead.Absent, store.read())
    }

    private fun inject(preferences: DirectoryTestPreferences, encryption: DirectoryTestEncryption, plaintext: String) {
        val encrypted = encryption.encrypt(plaintext, "alias", allowNewKey = true)
        preferences.strings["payload"] = encrypted.payload
        preferences.strings["iv"] = encrypted.iv
    }

    private fun newStore(): DirectoryConnectionStore =
        DirectoryConnectionStore(DirectoryTestPreferences(), DirectoryTestEncryption())

    private fun record(
        hostDeviceId: String = DEVICE_ID,
        name: String = "Desk",
        fingerprint: String = this.fingerprint,
        tokens: Map<String, DirectoryOriginToken> = emptyMap(),
    ) = DirectoryConnectionRecord(
        hostDeviceId = hostDeviceId,
        name = name,
        fingerprint = fingerprint,
        instanceId = null,
        tokens = tokens,
        lastConnectedAt = 333L,
    )

    private companion object {
        const val DEVICE_ID = "computer-1"
    }
}
