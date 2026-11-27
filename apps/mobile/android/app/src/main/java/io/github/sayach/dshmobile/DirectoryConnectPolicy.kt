package io.github.sayach.dshmobile

import java.security.MessageDigest

/** One candidate address for an account-directory computer. */
internal data class DirectoryCandidate(
    val origin: GatewayOrigin,
    val kind: String,
    val stable: Boolean,
    val order: Int,
)

/**
 * Ordering and identity rules for account-directory connections (plan §12.3).
 *
 * Addresses are tried LAN-first when the phone's Wi-Fi shares the /24, then
 * stable entries, then backend order. The reported fingerprint is the only
 * accepted server identity; no path may fall back to an ignored certificate.
 */
internal object DirectoryConnectPolicy {
    const val PER_ORIGIN_TIMEOUT_MS = 2_000L
    const val TOTAL_TIMEOUT_MS = 8_000L
    const val APPROVAL_POLL_MS = 2_000L
    const val APPROVAL_TIMEOUT_MS = 60_000L

    private val FINGERPRINT = Regex("^[a-f0-9]{64}$")
    private val IPV4 = Regex("^(?:\\d{1,3}\\.){3}\\d{1,3}$")

    /**
     * Normalize a backend-reported leaf fingerprint.
     *
     * @param raw - value as reported; an optional `sha256:` prefix and colons are tolerated.
     * @returns 64 lowercase hex characters, or `null` when the value cannot be a SHA-256 digest.
     */
    fun fingerprint(raw: String?): String? {
        val cleaned = raw.orEmpty().trim().lowercase()
            .removePrefix("sha256:")
            .replace(":", "")
            .replace(" ", "")
        return cleaned.takeIf { FINGERPRINT.matches(it) }
    }

    /**
     * Compute the fingerprint a certificate presents on the wire.
     *
     * @param encoded - DER bytes of the leaf certificate.
     * @returns 64 lowercase hex characters.
     */
    fun fingerprint(encoded: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(encoded)
            .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }

    /**
     * Whole seconds left in a pending approval window.
     *
     * @param expiresAt - epoch milliseconds when the computer stops accepting the approval.
     * @param now - current epoch milliseconds.
     * @returns remaining seconds rounded up so the last second still reads as 1, never negative.
     */
    fun approvalRemainingSeconds(expiresAt: Long, now: Long): Int {
        val remaining = expiresAt - now
        return if (remaining <= 0L) 0 else ((remaining + 999L) / 1_000L).toInt()
    }

    /**
     * Parse and order the origins one computer published.
     *
     * @param origins - entries in backend order.
     * @param wifiIpv4 - the phone's current Wi-Fi IPv4 address, or `null` when not on Wi-Fi.
     * @returns usable origins in attempt order; malformed and duplicate entries are dropped.
     */
    fun candidates(origins: List<DirectoryOrigin>, wifiIpv4: String?): List<DirectoryCandidate> =
        origins.mapIndexedNotNull { index, entry ->
            val origin = GatewayOrigin.parse(entry.url) ?: return@mapIndexedNotNull null
            DirectoryCandidate(origin, entry.kind, entry.stable, index)
        }
            .distinctBy { it.origin }
            .sortedWith(
                compareBy(
                    { if (sameLan24(wifiIpv4, it.origin.host)) 0 else 1 },
                    { if (it.stable) 0 else 1 },
                    { it.order },
                ),
            )

    /**
     * Whether an address shares the first three octets with the phone's Wi-Fi address.
     *
     * @param wifiIpv4 - the phone's Wi-Fi IPv4 address, or `null`.
     * @param host - one candidate origin host.
     */
    fun sameLan24(wifiIpv4: String?, host: String): Boolean {
        val phone = wifiIpv4?.trim() ?: return false
        if (!isPrivateIpv4(phone) || !IPV4.matches(host)) return false
        return phone.substringBeforeLast('.') == host.substringBeforeLast('.')
    }

    /**
     * Whether an origin is a LAN address, which also decides its access mode.
     *
     * @param origin - candidate origin.
     * @returns `true` for a private IPv4 literal host.
     */
    fun isLan(origin: GatewayOrigin): Boolean = isPrivateIpv4(origin.host)

    private fun isPrivateIpv4(host: String): Boolean {
        if (!IPV4.matches(host)) return false
        val parts = host.split('.').mapNotNull { it.toIntOrNull() }
        if (parts.size != 4 || parts.any { it !in 0..255 }) return false
        val (first, second) = parts
        return first == 10 || (first == 172 && second in 16..31) || (first == 192 && second == 168)
    }
}

/** The phone's current Wi-Fi IPv4 address, or `null` when it is not on Wi-Fi. */
internal object WifiLanAddress {
    /**
     * Read the active Wi-Fi link address without requiring a location permission.
     *
     * @param context - application context.
     * @returns dotted-quad IPv4 text, or `null`.
     */
    fun current(context: android.content.Context): String? = runCatching {
        val connectivity = context.getSystemService(android.net.ConnectivityManager::class.java)
        val network = connectivity.activeNetwork ?: return null
        val capabilities = connectivity.getNetworkCapabilities(network) ?: return null
        if (!capabilities.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)) return null
        connectivity.getLinkProperties(network)?.linkAddresses
            ?.firstOrNull { it.address is java.net.Inet4Address && !it.address.isLoopbackAddress }
            ?.address?.hostAddress
    }.getOrNull()
}
