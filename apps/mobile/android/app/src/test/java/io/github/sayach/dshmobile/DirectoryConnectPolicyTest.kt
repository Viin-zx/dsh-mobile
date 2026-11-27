package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DirectoryConnectPolicyTest {
    @Test
    fun fingerprintsAreNormalizedForStorageAndComparison() {
        val digest = "ab".repeat(32)

        assertEquals(digest, DirectoryConnectPolicy.fingerprint(digest))
        assertEquals(digest, DirectoryConnectPolicy.fingerprint(" SHA256:" + digest.chunked(2).joinToString(":").uppercase() + " "))
        assertNull(DirectoryConnectPolicy.fingerprint(null))
        assertNull(DirectoryConnectPolicy.fingerprint(""))
        assertNull(DirectoryConnectPolicy.fingerprint("ab"))
        assertNull(DirectoryConnectPolicy.fingerprint(digest + "0"))
        assertNull(DirectoryConnectPolicy.fingerprint("zz".repeat(32)))
    }

    @Test
    fun lanAddressesSortFirstThenStableThenBackendOrder() {
        val origins = listOf(
            DirectoryOrigin("https://relay-one.example.com", "relay", false),
            DirectoryOrigin("https://10.0.0.9", "lan", false),
            DirectoryOrigin("https://192.168.1.20", "lan", true),
            DirectoryOrigin("https://relay-two.example.com", "relay", false),
        )

        val ordered = DirectoryConnectPolicy.candidates(origins, "10.0.0.23")

        assertEquals(
            listOf(
                "https://10.0.0.9",
                "https://192.168.1.20",
                "https://relay-one.example.com",
                "https://relay-two.example.com",
            ),
            ordered.map { it.origin.serialized },
        )
        assertEquals("lan", ordered.first().kind)
        assertTrue(ordered[1].stable)
        assertEquals(listOf(1, 2, 0, 3), ordered.map { it.order })
    }

    @Test
    fun withoutWifiStableAddressesStillComeFirst() {
        val origins = listOf(
            DirectoryOrigin("https://relay.example.com", "relay", false),
            DirectoryOrigin("https://10.0.0.9", "lan", true),
        )

        val ordered = DirectoryConnectPolicy.candidates(origins, null)

        assertEquals(listOf("https://10.0.0.9", "https://relay.example.com"), ordered.map { it.origin.serialized })
    }

    @Test
    fun malformedAndDuplicateOriginsAreDropped() {
        val origins = listOf(
            DirectoryOrigin("http://10.0.0.5", "lan", true),
            DirectoryOrigin("https://10.0.0.5/path", "lan", true),
            DirectoryOrigin("https://10.0.0.5", "lan", true),
            DirectoryOrigin("https://10.0.0.5/", "lan", true),
            DirectoryOrigin("https://relay.example.com", "relay", true),
        )

        val ordered = DirectoryConnectPolicy.candidates(origins, null)

        assertEquals(listOf("https://10.0.0.5", "https://relay.example.com"), ordered.map { it.origin.serialized })
    }

    @Test
    fun sameLan24NeedsAPrivatePhoneAddressAndTheSameSubnet() {
        assertTrue(DirectoryConnectPolicy.sameLan24("192.168.1.7", "192.168.1.9"))
        assertTrue(DirectoryConnectPolicy.sameLan24("10.0.0.23", "10.0.0.9"))
        assertFalse(DirectoryConnectPolicy.sameLan24("192.168.1.7", "192.168.2.9"))
        assertFalse(DirectoryConnectPolicy.sameLan24("8.8.8.8", "8.8.8.9"))
        assertFalse(DirectoryConnectPolicy.sameLan24(null, "192.168.1.9"))
        assertFalse(DirectoryConnectPolicy.sameLan24("192.168.1.7", "relay.example.com"))
    }

    @Test
    fun onlyRfc1918LiteralsCountAsLan() {
        assertTrue(DirectoryConnectPolicy.isLan(origin("https://10.1.2.3")))
        assertTrue(DirectoryConnectPolicy.isLan(origin("https://172.16.0.1")))
        assertTrue(DirectoryConnectPolicy.isLan(origin("https://172.31.255.254")))
        assertTrue(DirectoryConnectPolicy.isLan(origin("https://192.168.0.10")))
        assertFalse(DirectoryConnectPolicy.isLan(origin("https://172.32.0.1")))
        assertFalse(DirectoryConnectPolicy.isLan(origin("https://127.0.0.1")))
        assertFalse(DirectoryConnectPolicy.isLan(origin("https://relay.example.com")))
    }

    @Test
    fun approvalCountdownNeverReportsNegativeSeconds() {
        assertEquals(60, DirectoryConnectPolicy.approvalRemainingSeconds(60_000L, 0L))
        assertEquals(59, DirectoryConnectPolicy.approvalRemainingSeconds(60_000L, 1_000L))
        assertEquals(1, DirectoryConnectPolicy.approvalRemainingSeconds(60_000L, 59_999L))
        assertEquals(0, DirectoryConnectPolicy.approvalRemainingSeconds(60_000L, 60_000L))
        assertEquals(0, DirectoryConnectPolicy.approvalRemainingSeconds(60_000L, 90_000L))
    }

    private fun origin(value: String): GatewayOrigin = GatewayOrigin.parse(value)!!
}
