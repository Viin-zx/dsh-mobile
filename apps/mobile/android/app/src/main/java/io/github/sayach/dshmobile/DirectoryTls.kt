package io.github.sayach.dshmobile

import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509TrustManager

/**
 * Server identity accepted for one account-directory origin.
 *
 * The directory only reports a leaf fingerprint; the LAN and relay listeners
 * serve the same self-signed leaf, so both paths pin that exact certificate and
 * never relax to an unrestricted trust manager (plan §12.3, §12.5).
 */
internal sealed interface DirectoryServerTrust {
    /** Accept only the leaf whose SHA-256 equals this 64-hex digest. */
    data class LeafFingerprint(val sha256Hex: String) : DirectoryServerTrust

    /** Accept a leaf issued by this pinned CA, used when a saved LAN pin is renewed. */
    data class PinnedCa(val der: ByteArray) : DirectoryServerTrust
}

/** Socket factories and hostname checks for directory-pinned HTTPS requests. */
internal object DirectoryTls {
    /**
     * Build the TLS socket factory for one trust decision.
     *
     * @param trust - the exact server identity accepted for this origin.
     * @returns a factory whose handshake fails on any other certificate.
     */
    fun socketFactory(trust: DirectoryServerTrust): SSLSocketFactory = when (trust) {
        is DirectoryServerTrust.PinnedCa -> PinnedTls.socketFactory(trust.der)
        is DirectoryServerTrust.LeafFingerprint -> {
            val manager = LeafFingerprintTrustManager(trust.sha256Hex)
            SSLContext.getInstance("TLS").apply { init(null, arrayOf<X509TrustManager>(manager), SecureRandom()) }.socketFactory
        }
    }

    /**
     * Hostname verification for one trust decision.
     *
     * A relay subdomain never appears in the listener certificate, so the exact
     * leaf fingerprint stands in for the hostname check; the verifier re-reads
     * the handshake's peer certificate and never returns true blindly.
     *
     * @param trust - the same decision used to build the socket factory.
     */
    fun hostnameVerifier(trust: DirectoryServerTrust): HostnameVerifier? = when (trust) {
        is DirectoryServerTrust.PinnedCa -> null
        is DirectoryServerTrust.LeafFingerprint -> HostnameVerifier { _, session ->
            session != null && peerMatchesFingerprint(session, trust.sha256Hex)
        }
    }

    private fun peerMatchesFingerprint(session: SSLSession, expected: String): Boolean = runCatching {
        val leaf = session.peerCertificates.firstOrNull() as? X509Certificate ?: return@runCatching false
        DirectoryConnectPolicy.fingerprint(leaf.encoded) == expected
    }.getOrDefault(false)

    private class LeafFingerprintTrustManager(private val expected: String) : X509TrustManager {
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit

        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            val leaf = chain?.firstOrNull() ?: throw CertificateException("missing server certificate")
            leaf.checkValidity()
            if (DirectoryConnectPolicy.fingerprint(leaf.encoded) != expected) {
                throw CertificateException("server certificate fingerprint mismatch")
            }
        }

        fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String, engine: SSLEngine?) = checkServerTrusted(chain, authType)
    }
}
