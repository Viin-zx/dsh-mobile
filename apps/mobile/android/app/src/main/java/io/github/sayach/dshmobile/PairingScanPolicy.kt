package io.github.sayach.dshmobile

/** A validated pairing link together with the connection mode implied by its host. */
internal data class PairingScanTarget(
    val connection: GatewayConnection,
    val mode: AccessMode,
)

/** Parses pairing QR contents while using the active flow for user-owned remote domains. */
internal object PairingScanPolicy {
    fun parse(rawValue: String, preferredMode: AccessMode? = null): PairingScanTarget? {
        val normalized = rawValue.trim()
        if (GatewayUrlPolicy.pairingKey(normalized) == null) return null
        val connection = GatewayConnection.parse(normalized) ?: return null
        val host = connection.origin.host
        // The link names one concrete origin, so its host decides the mode: a
        // private address is always the LAN path, and a known provider or relay
        // domain is always remote. A user-owned public domain stays ambiguous and
        // still requires the remote flow that the user explicitly chose.
        val mode = when {
            RemoteHostPolicy.isSupported(host) -> AccessMode.REMOTE
            !RemoteHostPolicy.isRemoteCandidate(host) -> AccessMode.LAN
            preferredMode == AccessMode.REMOTE -> AccessMode.REMOTE
            else -> return null
        }
        return PairingScanTarget(connection, mode)
    }
}
