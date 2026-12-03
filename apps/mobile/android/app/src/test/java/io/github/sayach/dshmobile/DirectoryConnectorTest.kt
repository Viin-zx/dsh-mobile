package io.github.sayach.dshmobile

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

private class ConnectorTestPreferences : CredentialPreferences {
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

private class ConnectorTestEncryption : CredentialEncryption {
    var failDecrypt = false
    var failEncrypt = false
    private val aliases = mutableSetOf<String>()
    override fun decrypt(payload: String, iv: String, alias: String): String {
        if (failDecrypt) throw CredentialStorageUnavailable()
        return String(Base64.getDecoder().decode(payload), Charsets.UTF_8)
    }
    override fun encrypt(plaintext: String, alias: String, allowNewKey: Boolean): EncryptedCredential {
        if (failEncrypt) throw CredentialStorageUnavailable()
        aliases.add(alias)
        return EncryptedCredential(Base64.getEncoder().encodeToString(plaintext.toByteArray(Charsets.UTF_8)), "iv")
    }
    override fun deleteKey(alias: String) {
        aliases.remove(alias)
    }
}

private data class RenewCall(
    val origin: GatewayOrigin,
    val token: String,
    val fingerprint: String,
    val expectedInstanceId: String?,
)

private data class RedeemCall(
    val origin: GatewayOrigin,
    val trust: DirectoryServerTrust,
    val ticket: String,
    val phoneDeviceId: String,
    val phoneName: String,
    val phonePublicKey: String,
    val timestamp: Long,
    val signature: String,
)

private class FakeRenewer : DirectorySessionRenewer {
    val calls = mutableListOf<RenewCall>()
    var onRenew: (RenewCall) -> NativeSession = { error("unexpected renew") }

    override fun renew(
        origin: GatewayOrigin,
        deviceToken: String,
        fingerprint: String,
        expectedInstanceId: String?,
    ): NativeSession {
        val call = RenewCall(origin, deviceToken, fingerprint, expectedInstanceId)
        calls += call
        return onRenew(call)
    }
}

private class FakePairingTransport : DirectoryPairingTransport {
    val redeemCalls = mutableListOf<RedeemCall>()
    val approvalCalls = mutableListOf<Pair<GatewayOrigin, String>>()
    var onRedeem: (RedeemCall) -> RedeemResult = { error("unexpected redeem") }
    var onApproval: (GatewayOrigin, String) -> DirectoryApprovalResult = { _, _ -> error("unexpected approval") }

    override fun redeem(
        origin: GatewayOrigin,
        trust: DirectoryServerTrust,
        ticket: String,
        phoneDeviceId: String,
        phoneName: String,
        phonePublicKey: String,
        timestamp: Long,
        signature: String,
    ): RedeemResult {
        val call = RedeemCall(origin, trust, ticket, phoneDeviceId, phoneName, phonePublicKey, timestamp, signature)
        redeemCalls += call
        return onRedeem(call)
    }

    override fun approvalStatus(origin: GatewayOrigin, trust: DirectoryServerTrust, approvalId: String): DirectoryApprovalResult {
        approvalCalls += origin to approvalId
        assertTrue(trust is DirectoryServerTrust.LeafFingerprint)
        return onApproval(origin, approvalId)
    }
}

private class TestClock(var current: Long) {
    fun now(): Long = current
    fun sleep(millis: Long) {
        current += millis
    }
}

private object ConnectorTestSigner : PhoneKeySigner {
    override fun publicKeyBase64Url(): String = "PUBLIC_KEY"
    override fun sign(payload: ByteArray): ByteArray = byteArrayOf(7)
}

class DirectoryConnectorTest {
    private val clock = TestClock(START)
    private val ticketRequests = mutableListOf<String>()

    @Test
    fun aStoredTokenRenewsOnItsExactOriginWithoutPairing() {
        val origin = origin("https://10.0.0.5")
        val store = seededStore(origin to OLD_TOKEN)
        val renewer = FakeRenewer().apply { onRenew = { session(it.origin, it.token) } }
        val transport = FakePairingTransport()
        val events = mutableListOf<DirectoryConnectEvent>()

        val result = connect(newConnector(transport, renewer), store = store, events = events)

        assertEquals(origin, result.origin)
        assertEquals(OLD_TOKEN, result.deviceToken)
        assertEquals(FINGERPRINT, result.fingerprint)
        assertEquals(listOf(origin), renewer.calls.map { it.origin })
        assertEquals(FINGERPRINT, renewer.calls.single().fingerprint)
        assertNull(renewer.calls.single().expectedInstanceId)
        assertTrue(transport.redeemCalls.isEmpty())
        assertTrue(ticketRequests.isEmpty())
        assertEquals(listOf(DirectoryConnectEvent.Attempting(origin)), events)
        assertEquals(OLD_TOKEN, store.load().single().tokenFor(origin)?.token)
        assertEquals(START, store.load().single().lastConnectedAt)
    }

    @Test
    fun anUnauthorizedStoredTokenIsDroppedAndPairingUsesTheSameAddress() {
        val origin = origin("https://10.0.0.5")
        val store = seededStore(origin to OLD_TOKEN)
        val renewer = FakeRenewer().apply {
            onRenew = { call ->
                if (call.token == OLD_TOKEN) throw NativeAuthFailure(NativeAuthFailureKind.PAIRING_EXPIRED)
                session(call.origin, call.token)
            }
        }
        val transport = FakePairingTransport().apply {
            onRedeem = { RedeemResult.Granted(credential(it.origin, NEW_TOKEN)) }
        }

        val result = connect(newConnector(transport, renewer), store = store)

        assertEquals(NEW_TOKEN, result.deviceToken)
        assertEquals(listOf(origin), transport.redeemCalls.map { it.origin })
        val trust = transport.redeemCalls.single().trust
        assertTrue(trust is DirectoryServerTrust.LeafFingerprint)
        assertEquals(FINGERPRINT, (trust as DirectoryServerTrust.LeafFingerprint).sha256Hex)
        assertEquals(NEW_TOKEN, store.load().single().tokenFor(origin)?.token)
        assertEquals(listOf(OLD_TOKEN, NEW_TOKEN), renewer.calls.map { it.token })
    }

    @Test
    fun aRevokedStoredTokenStopsWhenPairingIsForbidden() {
        val origin = origin("https://10.0.0.5")
        val store = seededStore(origin to OLD_TOKEN)
        val renewer = FakeRenewer().apply {
            onRenew = { throw NativeAuthFailure(NativeAuthFailureKind.DEVICE_REVOKED) }
        }
        val transport = FakePairingTransport()

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(transport, renewer), store = store, allowPairingAfterUnauthorized = false)
        }

        assertEquals(DirectoryConnectFailureKind.REMOVED, failure.kind)
        assertTrue(transport.redeemCalls.isEmpty())
        assertTrue(ticketRequests.isEmpty())
        assertNull(store.load().single().tokenFor(origin))
    }

    @Test
    fun aTlsFailureOnAStoredTokenAbortsWithoutDroppingItOrPairing() {
        val origin = origin("https://10.0.0.5")
        val store = seededStore(origin to OLD_TOKEN)
        val renewer = FakeRenewer().apply {
            onRenew = { throw NativeAuthFailure(NativeAuthFailureKind.TLS) }
        }
        val transport = FakePairingTransport()

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(transport, renewer), store = store)
        }

        assertEquals(DirectoryConnectFailureKind.IDENTITY_MISMATCH, failure.kind)
        assertTrue(transport.redeemCalls.isEmpty())
        assertEquals(OLD_TOKEN, store.load().single().tokenFor(origin)?.token)
    }

    @Test
    fun aSubstitutedIdentityDuringRedeemIsNotDowngraded() {
        val store = newStore()
        val renewer = FakeRenewer()
        val transport = FakePairingTransport().apply {
            onRedeem = { throw DirectoryPairingFailure(DirectoryPairingFailureKind.TLS) }
        }

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(transport, renewer), store = store)
        }

        assertEquals(DirectoryConnectFailureKind.IDENTITY_MISMATCH, failure.kind)
        assertEquals(1, transport.redeemCalls.size)
        assertTrue(store.load().isEmpty())
    }

    @Test
    fun approvalIsPolledUntilTheOperatorAllowsThePhone() {
        val origin = origin("https://10.0.0.5")
        val store = newStore()
        val transport = FakePairingTransport().apply {
            onRedeem = { RedeemResult.Pending("approval-1", clock.now() + 60_000) }
        }
        var polls = 0
        transport.onApproval = { polledOrigin, approvalId ->
            assertEquals("approval-1", approvalId)
            if (polls++ < 2) {
                DirectoryApprovalResult.Pending
            } else {
                DirectoryApprovalResult.Approved(credential(polledOrigin, NEW_TOKEN))
            }
        }
        val renewer = FakeRenewer().apply { onRenew = { session(it.origin, it.token) } }
        val events = mutableListOf<DirectoryConnectEvent>()

        val result = connect(newConnector(transport, renewer), store = store, events = events)

        assertEquals(NEW_TOKEN, result.deviceToken)
        assertEquals(
            listOf(
                DirectoryConnectEvent.Attempting(origin),
                DirectoryConnectEvent.WaitingApproval(START + 60_000),
            ),
            events,
        )
        assertEquals(3, transport.approvalCalls.size)
        assertEquals(3 * DirectoryConnectPolicy.APPROVAL_POLL_MS, clock.now() - START)
        assertEquals(NEW_TOKEN, store.load().single().tokenFor(origin)?.token)
    }

    @Test
    fun aDeniedApprovalIsReportedAndNoTokenIsStored() {
        val store = newStore()
        val transport = FakePairingTransport().apply {
            onRedeem = { RedeemResult.Pending("approval-1", clock.now() + 60_000) }
            onApproval = { _, _ -> DirectoryApprovalResult.Denied }
        }

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(transport, FakeRenewer()), store = store)
        }

        assertEquals(DirectoryConnectFailureKind.DENIED, failure.kind)
        assertTrue(store.load().isEmpty())
    }

    @Test
    fun anApprovalThatNeverArrivesTimesOutAfterTheSixtySecondBudget() {
        val store = newStore()
        val transport = FakePairingTransport().apply {
            onRedeem = { RedeemResult.Pending("approval-1", 0L) }
            onApproval = { _, _ -> DirectoryApprovalResult.Pending }
        }

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(transport, FakeRenewer()), store = store)
        }

        assertEquals(DirectoryConnectFailureKind.APPROVAL_TIMEOUT, failure.kind)
        assertEquals(DirectoryConnectPolicy.APPROVAL_TIMEOUT_MS, clock.now() - START)
        assertEquals((DirectoryConnectPolicy.APPROVAL_TIMEOUT_MS / DirectoryConnectPolicy.APPROVAL_POLL_MS).toInt(),
            transport.approvalCalls.size)
        assertTrue(store.load().isEmpty())
    }

    @Test
    fun aCredentialBoundToAnotherOriginIsRejected() {
        val store = newStore()
        val transport = FakePairingTransport().apply {
            onRedeem = { RedeemResult.Granted(PhoneCredential(NEW_TOKEN, "https://10.0.0.6", "10.0.0.6")) }
        }

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(transport, FakeRenewer()), store = store)
        }

        assertEquals(DirectoryConnectFailureKind.INVALID_RESPONSE, failure.kind)
        assertTrue(store.load().isEmpty())
    }

    @Test
    fun aCredentialHostCarriesTheNonDefaultPort() {
        val origin = origin("https://10.0.0.5:3443")
        val store = newStore()
        val transport = FakePairingTransport().apply {
            onRedeem = { RedeemResult.Granted(credential(origin, NEW_TOKEN)) }
        }
        val renewer = FakeRenewer().apply { onRenew = { session(it.origin, it.token) } }
        val desk = computer(origins = listOf(DirectoryOrigin(origin.serialized, "lan", true)))

        val result = connect(newConnector(transport, renewer), computer = desk, store = store)

        assertEquals(origin, result.origin)
        assertEquals(NEW_TOKEN, store.load().single().tokenFor(origin)?.token)
    }

    @Test
    fun aCredentialHostThatOmitsThePortIsRejected() {
        val origin = origin("https://10.0.0.5:3443")
        val store = newStore()
        val transport = FakePairingTransport().apply {
            onRedeem = { RedeemResult.Granted(PhoneCredential(NEW_TOKEN, origin.serialized, "10.0.0.5")) }
        }
        val desk = computer(origins = listOf(DirectoryOrigin(origin.serialized, "lan", true)))

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(transport, FakeRenewer()), computer = desk, store = store)
        }

        assertEquals(DirectoryConnectFailureKind.INVALID_RESPONSE, failure.kind)
        assertTrue(store.load().isEmpty())
    }

    @Test
    fun anOfflineComputerWithoutAddressesReportsItsLastSeenAge() {
        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(FakePairingTransport(), FakeRenewer()), computer = computer(online = false, origins = emptyList()))
        }

        assertEquals(DirectoryConnectFailureKind.OFFLINE, failure.kind)
        assertEquals(LAST_SEEN, failure.lastSeenAt)
    }

    @Test
    fun anOnlineComputerWithoutAddressesIsReportedDifferentlyFromOffline() {
        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(FakePairingTransport(), FakeRenewer()), computer = computer(origins = emptyList()))
        }

        assertEquals(DirectoryConnectFailureKind.NO_ADDRESS, failure.kind)
    }

    @Test
    fun aComputerWithoutAReportedFingerprintIsTemporarilyUnavailable() {
        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(FakePairingTransport(), FakeRenewer()), computer = computer(fingerprint = ""))
        }

        assertEquals(DirectoryConnectFailureKind.SERVER, failure.kind)
        assertTrue(ticketRequests.isEmpty())
    }

    @Test
    fun aMalformedFingerprintIsStillAnIdentityMismatch() {
        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(FakePairingTransport(), FakeRenewer()), computer = computer(fingerprint = "not-a-sha256"))
        }

        assertEquals(DirectoryConnectFailureKind.IDENTITY_MISMATCH, failure.kind)
        assertTrue(ticketRequests.isEmpty())
    }

    @Test
    fun aBackendOfflineTicketKeepsTheLastSeenAge() {
        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(
                newConnector(FakePairingTransport(), FakeRenewer(), ticket = { throw AccountFailure(AccountFailureKind.DEVICE_OFFLINE) }),
            )
        }

        assertEquals(DirectoryConnectFailureKind.OFFLINE, failure.kind)
        assertEquals(LAST_SEEN, failure.lastSeenAt)
    }

    @Test
    fun addressesAreAttemptedInPlanOrder() {
        val lan = origin("https://10.0.0.9")
        val stable = origin("https://192.168.1.20")
        val relayOne = origin("https://relay-one.example.com")
        val relayTwo = origin("https://relay-two.example.com")
        val computer = computer(
            origins = listOf(
                DirectoryOrigin(relayOne.serialized, "relay", false),
                DirectoryOrigin(lan.serialized, "lan", false),
                DirectoryOrigin(stable.serialized, "lan", true),
                DirectoryOrigin(relayTwo.serialized, "relay", false),
            ),
        )
        val events = mutableListOf<DirectoryConnectEvent>()

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(
                newConnector(FakePairingTransport(), FakeRenewer(), ticket = { throw AccountFailure(AccountFailureKind.NETWORK) }),
                computer = computer,
                events = events,
                wifiIpv4 = "10.0.0.23",
            )
        }

        assertEquals(DirectoryConnectFailureKind.NETWORK, failure.kind)
        assertEquals(listOf(lan, stable, relayOne, relayTwo), events.map { (it as DirectoryConnectEvent.Attempting).origin })
    }

    @Test
    fun cancellationStopsBeforeAnyNetworkOrStorageWork() {
        val store = newStore()
        val events = mutableListOf<DirectoryConnectEvent>()

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(FakePairingTransport(), FakeRenewer()), store = store, events = events, isCancelled = { true })
        }

        assertEquals(DirectoryConnectFailureKind.CANCELLED, failure.kind)
        assertTrue(ticketRequests.isEmpty())
        assertTrue(events.isEmpty())
    }

    @Test
    fun aRejectedTicketIsReplacedOnceOnTheNextAddress() {
        val first = origin("https://10.0.0.5")
        val second = origin("https://relay.example.com")
        val computer = computer(
            origins = listOf(
                DirectoryOrigin(first.serialized, "lan", true),
                DirectoryOrigin(second.serialized, "relay", true),
            ),
        )
        val transport = FakePairingTransport().apply {
            onRedeem = { call ->
                if (call.origin == first) throw DirectoryPairingFailure(DirectoryPairingFailureKind.REJECTED)
                RedeemResult.Granted(credential(call.origin, NEW_TOKEN))
            }
        }
        val renewer = FakeRenewer().apply { onRenew = { session(it.origin, it.token) } }

        val result = connect(newConnector(transport, renewer), computer = computer)

        assertEquals(second, result.origin)
        assertEquals(NEW_TOKEN, result.deviceToken)
        assertEquals(2, ticketRequests.size)
        assertEquals(2, transport.redeemCalls.size)
    }

    @Test
    fun aDroppedTokenStaysDroppedWhenPairingSucceedsOnAnotherAddress() {
        val first = origin("https://10.0.0.5")
        val second = origin("https://relay.example.com")
        val store = seededStore(first to OLD_TOKEN)
        val computer = computer(
            origins = listOf(
                DirectoryOrigin(first.serialized, "lan", true),
                DirectoryOrigin(second.serialized, "relay", true),
            ),
        )
        val renewer = FakeRenewer().apply {
            onRenew = { call ->
                if (call.origin == first) throw NativeAuthFailure(NativeAuthFailureKind.DEVICE_REVOKED)
                session(call.origin, call.token)
            }
        }
        val transport = FakePairingTransport().apply {
            onRedeem = { call ->
                if (call.origin == first) throw DirectoryPairingFailure(DirectoryPairingFailureKind.NETWORK)
                RedeemResult.Granted(credential(call.origin, NEW_TOKEN))
            }
        }

        val result = connect(newConnector(transport, renewer), computer = computer, store = store)

        assertEquals(second, result.origin)
        val stored = store.load().single()
        assertNull(stored.tokenFor(first))
        assertEquals(NEW_TOKEN, stored.tokenFor(second)?.token)
    }

    @Test
    fun aStoreThatCannotPersistIsReportedAsStorageFailure() {
        val encryption = ConnectorTestEncryption()
        val store = DirectoryConnectionStore(ConnectorTestPreferences(), encryption)
        encryption.failEncrypt = true
        val transport = FakePairingTransport().apply {
            onRedeem = { RedeemResult.Granted(credential(it.origin, NEW_TOKEN)) }
        }
        val renewer = FakeRenewer().apply { onRenew = { session(it.origin, it.token) } }

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(transport, renewer), store = store)
        }

        assertEquals(DirectoryConnectFailureKind.STORAGE, failure.kind)
        assertTrue(store.load().isEmpty())
    }

    @Test
    fun anUnstorableComputerIdIsAnInvalidResponse() {
        val transport = FakePairingTransport().apply {
            onRedeem = { RedeemResult.Granted(credential(it.origin, NEW_TOKEN)) }
        }
        val renewer = FakeRenewer().apply { onRenew = { session(it.origin, it.token) } }

        val failure = assertThrows(DirectoryConnectFailure::class.java) {
            connect(newConnector(transport, renewer), computer = computer(deviceId = "bad id!"))
        }

        assertEquals(DirectoryConnectFailureKind.INVALID_RESPONSE, failure.kind)
    }

    @Test
    fun renewalUsesTheStoredInstancePin() {
        val origin = origin("https://10.0.0.5")
        val store = seededStore(origin to OLD_TOKEN, instanceId = INSTANCE_ID)
        val renewer = FakeRenewer().apply {
            onRenew = { throw NativeAuthFailure(NativeAuthFailureKind.NETWORK) }
        }

        assertThrows(DirectoryConnectFailure::class.java) {
            connect(
                newConnector(FakePairingTransport(), renewer, ticket = { throw AccountFailure(AccountFailureKind.NETWORK) }),
                store = store,
            )
        }

        assertEquals(INSTANCE_ID, renewer.calls.first().expectedInstanceId)
    }

    private fun newConnector(
        transport: FakePairingTransport,
        renewer: FakeRenewer,
        ticket: (String) -> PairTicket = { PairTicket(it, Long.MAX_VALUE) },
    ): DirectoryConnector = DirectoryConnector(
        requestTicket = { _, _, _, _ ->
            val ticketId = "ticket-${ticketRequests.size + 1}"
            ticketRequests += ticketId
            ticket(ticketId)
        },
        pairing = transport,
        renew = renewer,
        now = clock::now,
        sleep = clock::sleep,
    )

    private fun connect(
        connector: DirectoryConnector,
        computer: DirectoryComputer = computer(),
        store: DirectoryConnectionStore = newStore(),
        events: MutableList<DirectoryConnectEvent> = mutableListOf(),
        wifiIpv4: String? = null,
        allowPairingAfterUnauthorized: Boolean = true,
        isCancelled: () -> Boolean = { false },
    ): DirectoryConnection = connector.connect(
        computer = computer,
        accountToken = "A".repeat(43),
        phoneDeviceId = "phone-1",
        phoneName = "Pixel Test",
        signer = ConnectorTestSigner,
        wifiIpv4 = wifiIpv4,
        store = store,
        allowPairingAfterUnauthorized = allowPairingAfterUnauthorized,
        isCancelled = isCancelled,
        onEvent = events::add,
    )

    private fun newStore(): DirectoryConnectionStore =
        DirectoryConnectionStore(ConnectorTestPreferences(), ConnectorTestEncryption())

    private fun seededStore(
        vararg tokens: Pair<GatewayOrigin, String>,
        instanceId: String? = null,
    ): DirectoryConnectionStore = newStore().apply {
        upsert(
            DirectoryConnectionRecord(
                hostDeviceId = DEVICE_ID,
                name = "Desk",
                fingerprint = FINGERPRINT,
                instanceId = instanceId,
                tokens = tokens.associate { (entryOrigin, token) ->
                    entryOrigin.serialized to DirectoryOriginToken(token, START)
                },
                lastConnectedAt = null,
            ),
        )
    }

    private fun computer(
        deviceId: String = DEVICE_ID,
        online: Boolean = true,
        origins: List<DirectoryOrigin> = listOf(DirectoryOrigin("https://10.0.0.5", "lan", true)),
        fingerprint: String = FINGERPRINT,
    ) = DirectoryComputer(
        deviceId = deviceId,
        name = "Desk",
        platform = "win32",
        online = online,
        lastSeenAt = LAST_SEEN,
        clientVersion = "0.1.0",
        tlsFingerprint = fingerprint,
        relayPublicUrl = null,
        relaySubdomain = null,
        origins = origins,
    )

    private fun session(origin: GatewayOrigin, token: String): NativeSession = NativeSession(
        origin = origin,
        instanceId = INSTANCE_ID,
        deviceId = "phone-device",
        deviceToken = token,
        deviceExpiresAt = null,
        sessionToken = "S".repeat(43),
        csrfToken = "C".repeat(43),
        sessionExpiresAt = Long.MAX_VALUE,
    )

    private fun credential(origin: GatewayOrigin, token: String): PhoneCredential =
        PhoneCredential(token, origin.serialized, origin.authority)

    private fun origin(value: String): GatewayOrigin = GatewayOrigin.parse(value)!!

    private companion object {
        const val DEVICE_ID = "computer-1"
        const val START = 1_000_000L
        const val LAST_SEEN = 1_000L
        val FINGERPRINT = "a".repeat(64)
        val INSTANCE_ID = "b".repeat(64)
        val OLD_TOKEN = "O".repeat(43)
        val NEW_TOKEN = "N".repeat(43)
    }
}
