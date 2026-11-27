package io.github.sayach.dshmobile

import java.io.IOException
import java.net.InetAddress
import java.security.KeyFactory
import java.security.KeyStore
import java.security.spec.PKCS8EncodedKeySpec
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Plan §12.3/§12.5: the public relay path pins the reported leaf fingerprint and never
 * falls back to a broader trust manager. These tests run real handshakes against a local
 * TLS listener presenting the fixture leaf.
 */
class DirectoryTlsTest {
    private val leafFingerprint = TestCertificates.instanceIdOf(TestCertificates.leafLoopback)
    private val otherFingerprint = TestCertificates.instanceIdOf(TestCertificates.leafOtherIp)

    @Test
    fun thePinnedLeafCompletesTheHandshake() {
        LoopbackTlsServer().use { server ->
            val factory = DirectoryTls.socketFactory(DirectoryServerTrust.LeafFingerprint(leafFingerprint))

            (factory.createSocket(LOOPBACK, server.port) as SSLSocket).use { socket ->
                socket.startHandshake()

                val peer = socket.session.peerCertificates.first() as java.security.cert.X509Certificate
                assertEquals(leafFingerprint, DirectoryConnectPolicy.fingerprint(peer.encoded))
            }
        }
    }

    @Test
    fun aLeafWithAnotherFingerprintIsRejectedDuringTheHandshake() {
        LoopbackTlsServer().use { server ->
            val factory = DirectoryTls.socketFactory(DirectoryServerTrust.LeafFingerprint(otherFingerprint))

            (factory.createSocket(LOOPBACK, server.port) as SSLSocket).use { socket ->
                assertThrows(SSLException::class.java) { socket.startHandshake() }
            }
        }
    }

    @Test
    fun theHostnameVerifierOnlyAcceptsThePinnedPeerCertificate() {
        LoopbackTlsServer().use { server ->
            val factory = DirectoryTls.socketFactory(DirectoryServerTrust.LeafFingerprint(leafFingerprint))

            (factory.createSocket(LOOPBACK, server.port) as SSLSocket).use { socket ->
                socket.startHandshake()
                val session = socket.session

                assertTrue(
                    DirectoryTls.hostnameVerifier(DirectoryServerTrust.LeafFingerprint(leafFingerprint))!!
                        .verify("relay.example.com", session),
                )
                assertFalse(
                    DirectoryTls.hostnameVerifier(DirectoryServerTrust.LeafFingerprint(otherFingerprint))!!
                        .verify("relay.example.com", session),
                )
            }
        }
    }

    @Test
    fun aPinnedCaKeepsStandardHostnameVerification() {
        assertNull(DirectoryTls.hostnameVerifier(DirectoryServerTrust.PinnedCa(TestCertificates.ingressCa)))
    }

    /** A listener that presents the ingress-issued loopback leaf for the fixture handshake. */
    private class LoopbackTlsServer : AutoCloseable {
        private val serverSocket: SSLServerSocket = serverContext().serverSocketFactory
            .createServerSocket(0, 4, InetAddress.getByName(LOOPBACK)) as SSLServerSocket

        val port: Int = serverSocket.localPort

        private val worker = Thread({ serve() }, "directory-tls-server").apply {
            isDaemon = true
            start()
        }

        override fun close() {
            runCatching { serverSocket.close() }
            worker.join(SOCKET_TIMEOUT_MS)
            check(!worker.isAlive) { "loopback TLS server did not stop" }
        }

        private fun serve() {
            while (true) {
                val socket = try {
                    serverSocket.accept()
                } catch (_: IOException) {
                    return
                }
                try {
                    (socket as SSLSocket).startHandshake()
                } catch (_: IOException) {
                    // A client that rejects the certificate ends only this connection.
                } finally {
                    runCatching { socket.close() }
                }
            }
        }

        private companion object {
            const val SOCKET_TIMEOUT_MS = 5_000L
            const val LOOPBACK = "127.0.0.1"

            fun serverContext(): SSLContext {
                val certificate = TestCertificates.certificate(TestCertificates.leafLoopback)
                val key = KeyFactory.getInstance("RSA")
                    .generatePrivate(PKCS8EncodedKeySpec(TestCertificates.leafLoopbackKey))
                val password = charArrayOf()
                val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
                    load(null)
                    setKeyEntry("leaf", key, password, arrayOf(certificate))
                }
                val managers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
                    .apply { init(store, password) }
                    .keyManagers
                return SSLContext.getInstance("TLS").apply { init(managers, null, null) }
            }
        }
    }

    private companion object {
        const val LOOPBACK = "127.0.0.1"
    }
}
