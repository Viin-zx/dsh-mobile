package io.github.sayach.dshmobile

import java.io.IOException

/** Progress reported while a directory connection is being orchestrated. */
internal sealed interface DirectoryConnectEvent {
    /** One candidate address is being attempted. */
    data class Attempting(val origin: GatewayOrigin) : DirectoryConnectEvent

    /** The computer queued this phone; the desktop operator must allow it. */
    data class WaitingApproval(val expiresAt: Long) : DirectoryConnectEvent
}

/** Distinguishable connection failures (copy lives in the UI). */
internal enum class DirectoryConnectFailureKind {
    CANCELLED,
    OFFLINE,
    REMOVED,
    NO_ADDRESS,
    NETWORK,
    TIMEOUT,
    IDENTITY_MISMATCH,
    REJECTED,
    DENIED,
    APPROVAL_TIMEOUT,
    RATE_LIMITED,
    UNAUTHORIZED,
    SERVER,
    STORAGE,
    INVALID_RESPONSE,
}

/** Typed orchestration failure; [lastSeenAt] is set for OFFLINE so the UI can show its age. */
internal class DirectoryConnectFailure(
    val kind: DirectoryConnectFailureKind,
    val lastSeenAt: Long = 0L,
    cause: Throwable? = null,
) : IOException(kind.name, cause)

/** A connected directory session ready to be opened in the WebView. */
internal data class DirectoryConnection(
    val computer: DirectoryComputer,
    val origin: GatewayOrigin,
    val fingerprint: String,
    val session: NativeSession,
    val deviceToken: String,
)

/** Renewal seam so orchestration tests never touch a socket. */
internal fun interface DirectorySessionRenewer {
    fun renew(origin: GatewayOrigin, deviceToken: String, fingerprint: String, expectedInstanceId: String?): NativeSession
}

/** The unauthenticated gateway endpoints used while pairing. */
internal interface DirectoryPairingTransport {
    fun redeem(
        origin: GatewayOrigin,
        trust: DirectoryServerTrust,
        ticket: String,
        phoneDeviceId: String,
        phoneName: String,
        phonePublicKey: String,
        timestamp: Long,
        signature: String,
    ): RedeemResult

    fun approvalStatus(origin: GatewayOrigin, trust: DirectoryServerTrust, approvalId: String): DirectoryApprovalResult
}

/**
 * Plan §12.3: stored token → redeem → operator approval, one address at a time.
 *
 * A stored token is renewed first on its exact origin. A 401 drops that token and
 * falls through to pairing; a TLS failure aborts the whole attempt because the
 * computer's identity is no longer the one the backend reported. A computer that
 * has not reported any fingerprint yet is reported as temporarily unavailable.
 * The 8-second address budget excludes the operator wait and the backend ticket call.
 */
internal class DirectoryConnector(
    private val requestTicket: (accountToken: String, hostDeviceId: String, phoneName: String, phonePublicKey: String) -> PairTicket,
    private val pairing: DirectoryPairingTransport,
    private val renew: DirectorySessionRenewer,
    private val now: () -> Long = System::currentTimeMillis,
    private val sleep: (Long) -> Unit = { Thread.sleep(it) },
) {
    /**
     * Connect to one computer.
     *
     * Each address is attempted in plan §12.3 order: the token saved for that
     * exact origin first, then pairing on the same address. A 401 drops that
     * origin's token; page-triggered renewal passes
     * `allowPairingAfterUnauthorized = false` so a revoked phone stops instead
     * of silently queueing a new approval.
     *
     * @param computer - the freshly listed directory row.
     * @param accountToken - account access token used only for the backend ticket.
     * @param phoneDeviceId - stable phone id sent in the ticket and signature.
     * @param phoneName - phone name shown on the computer.
     * @param signer - non-exportable phone signing key.
     * @param wifiIpv4 - current Wi-Fi address used for LAN-first ordering.
     * @param store - per-computer token storage.
     * @param allowPairingAfterUnauthorized - whether a 401 may continue into pairing.
     * @param isCancelled - polled between steps and while waiting for approval.
     * @param onEvent - progress callback invoked from the calling thread.
     */
    fun connect(
        computer: DirectoryComputer,
        accountToken: String,
        phoneDeviceId: String,
        phoneName: String,
        signer: PhoneKeySigner,
        wifiIpv4: String?,
        store: DirectoryConnectionStore,
        allowPairingAfterUnauthorized: Boolean = true,
        isCancelled: () -> Boolean,
        onEvent: (DirectoryConnectEvent) -> Unit,
    ): DirectoryConnection {
        val candidates = DirectoryConnectPolicy.candidates(computer.origins, wifiIpv4)
        if (candidates.isEmpty()) {
            fail(
                if (computer.online) DirectoryConnectFailureKind.NO_ADDRESS else DirectoryConnectFailureKind.OFFLINE,
                computer.lastSeenAt,
            )
        }
        // An empty value means the computer has not reported a listener certificate
        // yet; that is a temporarily unavailable computer, not a substituted identity.
        val fingerprint = DirectoryConnectPolicy.fingerprint(computer.tlsFingerprint)
            ?: fail(
                if (computer.tlsFingerprint.isBlank()) DirectoryConnectFailureKind.SERVER
                else DirectoryConnectFailureKind.IDENTITY_MISMATCH,
            )
        val record = store.load().firstOrNull { it.hostDeviceId == computer.deviceId }
        var budget = DirectoryConnectPolicy.TOTAL_TIMEOUT_MS
        var ticket: PairTicket? = null
        var ticketRejected = false
        var last: DirectoryConnectFailure? = null

        for (candidate in candidates) {
            checkCancelled(isCancelled)
            if (budget <= 0L) break
            onEvent(DirectoryConnectEvent.Attempting(candidate.origin))

            // Step 2: a token saved for this exact origin.
            val stored = record?.tokenFor(candidate.origin)
            if (stored != null) {
                val started = now()
                val outcome = runCatching {
                    renew.renew(candidate.origin, stored.token, fingerprint, record.instanceId)
                }
                budget -= now() - started
                val session = outcome.getOrNull()
                if (session != null) {
                    return persist(
                        store, computer, fingerprint, record, candidate.origin, stored.token, session,
                    )
                }
                val failure = outcome.exceptionOrNull()
                when (renewFailureKind(failure)) {
                    RenewFailure.REVOKED -> {
                        dropToken(store, computer, candidate.origin)
                        if (!allowPairingAfterUnauthorized) {
                            throw DirectoryConnectFailure(DirectoryConnectFailureKind.REMOVED, cause = failure)
                        }
                    }
                    RenewFailure.IDENTITY -> fail(DirectoryConnectFailureKind.IDENTITY_MISMATCH, cause = failure)
                    RenewFailure.TRANSIENT -> {
                        last = failure as? DirectoryConnectFailure ?: transientFailure(failure)
                        continue
                    }
                }
                checkCancelled(isCancelled)
                if (budget <= 0L) break
            }

            // Step 3: redeem a backend ticket on the same address.
            val cachedTicket = ticket
            val usedTicket = try {
                if (cachedTicket != null && now() < cachedTicket.expiresAt) cachedTicket
                else fetchTicket(accountToken, computer.deviceId, phoneName, signer).also { ticket = it }
            } catch (failure: DirectoryConnectFailure) {
                when (failure.kind) {
                    DirectoryConnectFailureKind.OFFLINE -> throw DirectoryConnectFailure(
                        DirectoryConnectFailureKind.OFFLINE, computer.lastSeenAt, failure,
                    )
                    DirectoryConnectFailureKind.UNAUTHORIZED,
                    DirectoryConnectFailureKind.REMOVED,
                    DirectoryConnectFailureKind.RATE_LIMITED,
                    DirectoryConnectFailureKind.STORAGE,
                    DirectoryConnectFailureKind.CANCELLED,
                    -> throw failure
                    else -> {
                        last = failure
                        continue
                    }
                }
            }
            val started = now()
            val attempt = try {
                pairOnOrigin(
                    origin = candidate.origin,
                    computer = computer,
                    fingerprint = fingerprint,
                    phoneDeviceId = phoneDeviceId,
                    phoneName = phoneName,
                    signer = signer,
                    ticket = usedTicket,
                    isCancelled = isCancelled,
                    onEvent = onEvent,
                )
            } catch (failure: DirectoryConnectFailure) {
                budget -= now() - started
                when (failure.kind) {
                    DirectoryConnectFailureKind.DENIED,
                    DirectoryConnectFailureKind.UNAUTHORIZED,
                    DirectoryConnectFailureKind.OFFLINE,
                    DirectoryConnectFailureKind.REMOVED,
                    DirectoryConnectFailureKind.RATE_LIMITED,
                    DirectoryConnectFailureKind.STORAGE,
                    DirectoryConnectFailureKind.IDENTITY_MISMATCH,
                    DirectoryConnectFailureKind.APPROVAL_TIMEOUT,
                    DirectoryConnectFailureKind.CANCELLED,
                    -> throw failure
                    DirectoryConnectFailureKind.REJECTED -> {
                        // A spent or stale ticket wastes every remaining address; retry once.
                        if (ticketRejected) throw failure
                        ticketRejected = true
                        ticket = null
                        last = failure
                    }
                    else -> last = failure
                }
                continue
            }
            budget -= now() - started
            return persist(
                store, computer, fingerprint, record, attempt.origin, attempt.token, attempt.session,
            )
        }
        throw last ?: DirectoryConnectFailure(DirectoryConnectFailureKind.NETWORK)
    }

    private data class RedeemAttempt(
        val origin: GatewayOrigin,
        val token: String,
        val session: NativeSession,
    )

    private fun pairOnOrigin(
        origin: GatewayOrigin,
        computer: DirectoryComputer,
        fingerprint: String,
        phoneDeviceId: String,
        phoneName: String,
        signer: PhoneKeySigner,
        ticket: PairTicket,
        isCancelled: () -> Boolean,
        onEvent: (DirectoryConnectEvent) -> Unit,
    ): RedeemAttempt {
        val trust = DirectoryServerTrust.LeafFingerprint(fingerprint)
        checkCancelled(isCancelled)
        val publicKey = phonePublicKey(signer)
        val timestamp = now()
        val signature = runCatching {
            base64Url(signer.sign(redeemPayload(ticket.ticket, phoneDeviceId, timestamp)))
        }.getOrElse { fail(DirectoryConnectFailureKind.STORAGE, cause = it) }
        val result = runCatching {
            pairing.redeem(
                origin = origin,
                trust = trust,
                ticket = ticket.ticket,
                phoneDeviceId = phoneDeviceId,
                phoneName = phoneName,
                phonePublicKey = publicKey,
                timestamp = timestamp,
                signature = signature,
            )
        }
        val redeemed = result.getOrElse { error ->
            if (error is DirectoryPairingFailure) {
                when (error.kind) {
                    DirectoryPairingFailureKind.TLS -> fail(DirectoryConnectFailureKind.IDENTITY_MISMATCH, cause = error)
                    DirectoryPairingFailureKind.NETWORK -> fail(DirectoryConnectFailureKind.NETWORK, cause = error)
                    DirectoryPairingFailureKind.TIMEOUT -> fail(DirectoryConnectFailureKind.TIMEOUT, cause = error)
                    DirectoryPairingFailureKind.SERVER -> fail(DirectoryConnectFailureKind.SERVER, cause = error)
                    DirectoryPairingFailureKind.RATE_LIMITED -> fail(DirectoryConnectFailureKind.RATE_LIMITED, cause = error)
                    DirectoryPairingFailureKind.UNAUTHORIZED -> fail(DirectoryConnectFailureKind.UNAUTHORIZED, cause = error)
                    DirectoryPairingFailureKind.OFFLINE -> fail(DirectoryConnectFailureKind.OFFLINE, computer.lastSeenAt, error)
                    DirectoryPairingFailureKind.INVALID_RESPONSE -> fail(DirectoryConnectFailureKind.INVALID_RESPONSE, cause = error)
                    DirectoryPairingFailureKind.REJECTED -> fail(DirectoryConnectFailureKind.REJECTED, cause = error)
                }
            }
            throw error
        }
        val credential = when (redeemed) {
            is RedeemResult.Granted -> redeemed.credential
            is RedeemResult.Pending -> {
                onEvent(DirectoryConnectEvent.WaitingApproval(redeemed.expiresAt))
                pollApproval(origin, trust, redeemed.approvalId, redeemed.expiresAt, isCancelled)
            }
        }
        if (credential.origin != origin.serialized || credential.host != origin.authority) {
            fail(DirectoryConnectFailureKind.INVALID_RESPONSE)
        }
        val token = credential.token
        val session = renewAfterIssue(origin, token, fingerprint)
        return RedeemAttempt(origin, token, session)
    }

    private fun pollApproval(
        origin: GatewayOrigin,
        trust: DirectoryServerTrust,
        approvalId: String,
        expiresAt: Long,
        isCancelled: () -> Boolean,
    ): PhoneCredential {
        val started = now()
        val deadline = minOf(
            started + DirectoryConnectPolicy.APPROVAL_TIMEOUT_MS,
            expiresAt.takeIf { it > started } ?: Long.MAX_VALUE,
        )
        while (true) {
            val remaining = deadline - now()
            if (remaining <= 0L) fail(DirectoryConnectFailureKind.APPROVAL_TIMEOUT)
            sleep(minOf(DirectoryConnectPolicy.APPROVAL_POLL_MS, remaining))
            checkCancelled(isCancelled)
            val result = runCatching { pairing.approvalStatus(origin, trust, approvalId) }
                .getOrElse { error ->
                    if (error is DirectoryPairingFailure) {
                        when (error.kind) {
                            DirectoryPairingFailureKind.TLS -> fail(DirectoryConnectFailureKind.IDENTITY_MISMATCH, cause = error)
                            DirectoryPairingFailureKind.RATE_LIMITED -> fail(DirectoryConnectFailureKind.RATE_LIMITED, cause = error)
                            else -> fail(DirectoryConnectFailureKind.NETWORK, cause = error)
                        }
                    }
                    throw error
                }
            when (result) {
                DirectoryApprovalResult.Pending -> Unit
                is DirectoryApprovalResult.Approved -> return result.credential
                DirectoryApprovalResult.Denied -> fail(DirectoryConnectFailureKind.DENIED)
                DirectoryApprovalResult.Expired -> fail(DirectoryConnectFailureKind.APPROVAL_TIMEOUT)
                DirectoryApprovalResult.Missing -> fail(DirectoryConnectFailureKind.INVALID_RESPONSE)
            }
        }
    }

    private fun renewAfterIssue(
        origin: GatewayOrigin,
        token: String,
        fingerprint: String,
    ): NativeSession {
        var lastError: Throwable? = null
        repeat(2) {
            val result = runCatching { renew.renew(origin, token, fingerprint, null) }
            result.getOrNull()?.let { return it }
            lastError = result.exceptionOrNull()
            val kind = (lastError as? NativeAuthFailure)?.kind
            if (kind != NativeAuthFailureKind.NETWORK && kind != NativeAuthFailureKind.TIMEOUT) {
                throw DirectoryConnectFailure(DirectoryConnectFailureKind.INVALID_RESPONSE, cause = lastError)
            }
        }
        throw DirectoryConnectFailure(DirectoryConnectFailureKind.NETWORK, cause = lastError)
    }

    private enum class RenewFailure { REVOKED, IDENTITY, TRANSIENT }

    private fun renewFailureKind(failure: Throwable?): RenewFailure = when ((failure as? NativeAuthFailure)?.kind) {
        NativeAuthFailureKind.DEVICE_REVOKED,
        NativeAuthFailureKind.DEVICE_EXPIRED,
        NativeAuthFailureKind.PAIRING_EXPIRED,
        -> RenewFailure.REVOKED
        NativeAuthFailureKind.TLS -> RenewFailure.IDENTITY
        else -> RenewFailure.TRANSIENT
    }

    private fun transientFailure(failure: Throwable?): DirectoryConnectFailure = when ((failure as? NativeAuthFailure)?.kind) {
        NativeAuthFailureKind.NETWORK -> DirectoryConnectFailure(DirectoryConnectFailureKind.NETWORK, cause = failure)
        NativeAuthFailureKind.TIMEOUT -> DirectoryConnectFailure(DirectoryConnectFailureKind.TIMEOUT, cause = failure)
        NativeAuthFailureKind.SERVER_UNAVAILABLE -> DirectoryConnectFailure(DirectoryConnectFailureKind.SERVER, cause = failure)
        NativeAuthFailureKind.RATE_LIMITED -> DirectoryConnectFailure(DirectoryConnectFailureKind.RATE_LIMITED, cause = failure)
        else -> DirectoryConnectFailure(DirectoryConnectFailureKind.INVALID_RESPONSE, cause = failure)
    }

    private fun fetchTicket(
        accountToken: String,
        hostDeviceId: String,
        phoneName: String,
        signer: PhoneKeySigner,
    ): PairTicket {
        val publicKey = phonePublicKey(signer)
        return try {
            requestTicket(accountToken, hostDeviceId, phoneName, publicKey)
        } catch (error: AccountFailure) {
            throw when (error.kind) {
                AccountFailureKind.DEVICE_OFFLINE -> DirectoryConnectFailure(DirectoryConnectFailureKind.OFFLINE, cause = error)
                AccountFailureKind.DEVICE_NOT_FOUND -> DirectoryConnectFailure(DirectoryConnectFailureKind.REMOVED, cause = error)
                AccountFailureKind.UNAUTHORIZED -> DirectoryConnectFailure(DirectoryConnectFailureKind.UNAUTHORIZED, cause = error)
                AccountFailureKind.RATE_LIMITED -> DirectoryConnectFailure(DirectoryConnectFailureKind.RATE_LIMITED, cause = error)
                AccountFailureKind.NETWORK -> DirectoryConnectFailure(DirectoryConnectFailureKind.NETWORK, cause = error)
                AccountFailureKind.TIMEOUT -> DirectoryConnectFailure(DirectoryConnectFailureKind.TIMEOUT, cause = error)
                AccountFailureKind.SERVER -> DirectoryConnectFailure(DirectoryConnectFailureKind.SERVER, cause = error)
                else -> DirectoryConnectFailure(DirectoryConnectFailureKind.INVALID_RESPONSE, cause = error)
            }
        }
    }

    private fun phonePublicKey(signer: PhoneKeySigner): String = runCatching { signer.publicKeyBase64Url() }
        .getOrElse { fail(DirectoryConnectFailureKind.STORAGE, cause = it) }

    private fun dropToken(store: DirectoryConnectionStore, computer: DirectoryComputer, origin: GatewayOrigin) {
        try {
            store.update(computer.deviceId) { current ->
                current.copy(tokens = current.tokens - origin.serialized)
            }
        } catch (_: CredentialStorageUnavailable) {
            // An unreadable slot cannot record the removal; the final persist reports it.
        }
    }

    private fun persist(
        store: DirectoryConnectionStore,
        computer: DirectoryComputer,
        fingerprint: String,
        record: DirectoryConnectionRecord?,
        origin: GatewayOrigin,
        token: String,
        session: NativeSession,
    ): DirectoryConnection {
        val timestamp = now()
        val name = sanitizedName(computer.name).ifEmpty { FALLBACK_NAME }
        // Re-read so a token dropped after a 401 stays dropped.
        val base = store.load().firstOrNull { it.hostDeviceId == computer.deviceId }
            ?: record
            ?: DirectoryConnectionRecord(
                hostDeviceId = computer.deviceId,
                name = name,
                fingerprint = fingerprint,
                instanceId = null,
                tokens = emptyMap(),
                lastConnectedAt = null,
            )
        val updated = base.copy(
            name = sanitizedName(computer.name).ifEmpty { base.name },
            fingerprint = fingerprint,
            instanceId = session.instanceId,
            tokens = base.tokens + (origin.serialized to DirectoryOriginToken(token, timestamp)),
            lastConnectedAt = timestamp,
        )
        try {
            store.upsert(updated)
        } catch (error: CredentialStorageUnavailable) {
            throw DirectoryConnectFailure(DirectoryConnectFailureKind.STORAGE, cause = error)
        } catch (error: IllegalArgumentException) {
            // The backend-supplied computer id cannot be the key of a stored row.
            throw DirectoryConnectFailure(DirectoryConnectFailureKind.INVALID_RESPONSE, cause = error)
        }
        return DirectoryConnection(computer, origin, fingerprint, session, token)
    }

    private fun sanitizedName(raw: String): String {
        val cleaned = raw.filter { it.code >= 0x20 && it.code != 0x7f }.trim().take(64)
        return cleaned
    }

    private fun checkCancelled(isCancelled: () -> Boolean) {
        if (isCancelled()) fail(DirectoryConnectFailureKind.CANCELLED)
    }

    private companion object {
        const val FALLBACK_NAME = "Computer"
    }

    private fun fail(
        kind: DirectoryConnectFailureKind,
        lastSeenAt: Long = 0L,
        cause: Throwable? = null,
    ): Nothing = throw DirectoryConnectFailure(kind, lastSeenAt, cause)
}

/** Production renewal: pinned leaf fingerprint and the plan's 2-second per-address budget. */
internal class NativeDirectorySessionRenewer : DirectorySessionRenewer {
    private val timeouts = NativeAuthTimeouts(
        bootstrapConnectMs = DirectoryConnectPolicy.PER_ORIGIN_TIMEOUT_MS.toInt(),
        bootstrapReadMs = DirectoryConnectPolicy.PER_ORIGIN_TIMEOUT_MS.toInt(),
        authConnectMs = DirectoryConnectPolicy.PER_ORIGIN_TIMEOUT_MS.toInt(),
        authReadMs = DirectoryConnectPolicy.PER_ORIGIN_TIMEOUT_MS.toInt(),
    )

    override fun renew(
        origin: GatewayOrigin,
        deviceToken: String,
        fingerprint: String,
        expectedInstanceId: String?,
    ): NativeSession = NativeAuthClient.renew(
        origin = origin,
        deviceToken = deviceToken,
        caCertificate = null,
        expectedInstanceId = expectedInstanceId,
        leafFingerprint = fingerprint,
        timeouts = timeouts,
    )
}
