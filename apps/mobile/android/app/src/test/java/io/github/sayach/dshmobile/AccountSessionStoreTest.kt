package io.github.sayach.dshmobile

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

private class AccountTestPreferences : CredentialPreferences {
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

private class AccountTestEncryption : CredentialEncryption {
    private val aliases = mutableSetOf<String>()
    var failDecrypt = false
    override fun decrypt(payload: String, iv: String, alias: String): String {
        if (failDecrypt || alias !in aliases) throw CredentialStorageUnavailable()
        return String(Base64.getDecoder().decode(payload), Charsets.UTF_8)
    }
    override fun encrypt(plaintext: String, alias: String, allowNewKey: Boolean): EncryptedCredential {
        if (alias !in aliases && !allowNewKey) throw CredentialStorageUnavailable()
        aliases.add(alias)
        return EncryptedCredential(Base64.getEncoder().encodeToString(plaintext.toByteArray()), "iv")
    }
    override fun deleteKey(alias: String) {
        aliases.remove(alias)
    }
}

class AccountSessionStoreTest {
    private val session = AccountSession(
        accessToken = "t".repeat(43),
        user = AccountUser(userId = "42", maskedPhone = "138****8000", nickname = "Mio"),
    )

    @Test
    fun roundTripsTheSessionThroughTheEncryptedSlot() {
        val store = AccountSessionStore(AccountTestPreferences(), AccountTestEncryption())

        assertEquals(CredentialRead.Absent, store.read())
        store.save(session)
        assertEquals(session, store.load())
    }

    @Test
    fun anUnreadableSlotIsNotOverwrittenByANewLogin() {
        val encryption = AccountTestEncryption()
        val store = AccountSessionStore(AccountTestPreferences(), encryption)
        store.save(session)
        encryption.failDecrypt = true

        assertEquals(CredentialRead.Unreadable, store.read())
        assertThrows(CredentialStorageUnavailable::class.java) { store.save(session) }
        assertEquals(CredentialRead.Unreadable, store.read())
    }

    @Test
    fun halfWrittenAndMalformedSlotsStayDistinctFromSignedOut() {
        val preferences = AccountTestPreferences()
        val encryption = AccountTestEncryption()
        val store = AccountSessionStore(preferences, encryption)
        preferences.strings["session"] = "payload"
        assertEquals(CredentialRead.Unreadable, store.read())

        val malformed = encryption.encrypt("\n\n\n", "mauwork_account_v1", allowNewKey = true)
        preferences.strings["session"] = malformed.payload
        preferences.strings["sessionIv"] = malformed.iv
        assertEquals(CredentialRead.Unreadable, store.read())

        preferences.strings.clear()
        assertEquals(CredentialRead.Absent, store.read())
    }

    @Test
    fun legacyJsonNullProfileTextIsNormalizedOnRead() {
        val preferences = AccountTestPreferences()
        val encryption = AccountTestEncryption()
        val legacy = encryption.encrypt("t\n42\nnull\nnull", "mauwork_account_v1", allowNewKey = true)
        preferences.strings["session"] = legacy.payload
        preferences.strings["sessionIv"] = legacy.iv
        val store = AccountSessionStore(preferences, encryption)

        val user = store.load()?.user

        assertEquals("", user?.maskedPhone)
        assertEquals("", user?.nickname)
    }

    @Test
    fun clearingTheSlotOnlyRemovesTheAccountToken() {
        val store = AccountSessionStore(AccountTestPreferences(), AccountTestEncryption())
        store.save(session)

        store.clear()

        assertNull(store.load())
        assertEquals(CredentialRead.Absent, store.read())
    }
}
