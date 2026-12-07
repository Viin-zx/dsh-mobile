package io.github.sayach.dshmobile

import java.io.ByteArrayInputStream
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.SSLException
import javax.net.ssl.TrustManagerFactory

/**
 * App-private TLS trust anchored to the CA fingerprint carried by the pairing key.
 *
 * A pinned CA identifies one computer: the pairing key fingerprints it and the app pins the
 * exact origin, so any leaf issued by that CA belongs to the same computer. The managed leaf
 * names only LAN addresses; relay and tunnel hostnames never appear in its SAN, so the CA pin
 * stands in for the hostname check (plan §12.3).
 */
internal object PinnedTls {
    /**
     * Hostname policy for requests whose server identity is a pinned CA or a fingerprint
     * checked after download.
     *
     * The managed listener leaf names only LAN addresses, so the default verifier rejects every
     * relay, iroh and tunnel origin even though the pinned CA already authenticates the computer.
     */
    val hostnameVerifier: HostnameVerifier = HostnameVerifier { _, session -> session != null }

    fun socketFactory(caDer: ByteArray): SSLSocketFactory {
        val ca = certificate(caDer)
        try {
            ca.checkValidity()
        } catch (failure: java.security.cert.CertificateException) {
            throw SSLException("Pinned CA is outside its validity period", failure)
        }
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setCertificateEntry("dsh-mobile", ca)
        }
        val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
            init(store)
        }.trustManagers
        return SSLContext.getInstance("TLS").apply { init(null, managers, null) }.socketFactory
    }

    /**
     * Trust [caDer] for one HTTPS request and replace the inapplicable hostname check.
     *
     * @param connection the request connection to configure.
     * @param caDer the pinned, self-signed CA that must have issued the served leaf.
     */
    fun applyTo(connection: HttpsURLConnection, caDer: ByteArray) {
        connection.sslSocketFactory = socketFactory(caDer)
        connection.hostnameVerifier = hostnameVerifier
    }

    fun acceptsWebViewLeaf(caDer: ByteArray, leaf: X509Certificate?): Boolean = runCatching {
        require(leaf != null)
        val ca = certificate(caDer)
        ca.checkValidity()
        leaf.checkValidity()
        require(ca.basicConstraints >= 0 && leaf.basicConstraints < 0)
        require(leaf.issuerX500Principal == ca.subjectX500Principal)
        leaf.verify(ca.publicKey)
        val usages = leaf.extendedKeyUsage
        require(usages == null || SERVER_AUTH in usages)
        true
    }.getOrDefault(false)

    private fun certificate(der: ByteArray): X509Certificate = CertificateFactory.getInstance("X.509")
        .generateCertificate(ByteArrayInputStream(der)) as X509Certificate

    private const val SERVER_AUTH = "1.3.6.1.5.5.7.3.1"
}
