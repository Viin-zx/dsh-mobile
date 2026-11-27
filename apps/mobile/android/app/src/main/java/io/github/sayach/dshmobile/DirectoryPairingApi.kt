package io.github.sayach.dshmobile

import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLException

/** Backend-issued one-time pairing ticket. */
internal data class PairTicket(val ticket: String, val expiresAt: Long)

/** One device credential issued by a computer for the exact origin used to redeem. */
internal data class PhoneCredential(val token: String, val origin: String, val host: String)

/** Outcome of one redeem request. */
internal sealed interface RedeemResult {
    data class Granted(val credential: PhoneCredential) : RedeemResult
    data class Pending(val approvalId: String, val expiresAt: Long) : RedeemResult
}

/** Outcome of one approval poll. */
internal sealed interface DirectoryApprovalResult {
    data object Pending : DirectoryApprovalResult
    data class Approved(val credential: PhoneCredential) : DirectoryApprovalResult
    data object Denied : DirectoryApprovalResult
    data object Expired : DirectoryApprovalResult
    /** The computer no longer knows this approval, or already handed out its credential. */
    data object Missing : DirectoryApprovalResult
}

/** Failure classes the connection orchestration distinguishes. */
internal enum class DirectoryPairingFailureKind {
    OFFLINE,
    REJECTED,
    RATE_LIMITED,
    UNAUTHORIZED,
    NETWORK,
    TIMEOUT,
    TLS,
    SERVER,
    INVALID_RESPONSE,
}

/** Typed redeem/approval failure; server text never reaches the user verbatim. */
internal class DirectoryPairingFailure(
    val kind: DirectoryPairingFailureKind,
    cause: Throwable? = null,
) : IOException(kind.name, cause)

private const val MAX_PAIRING_RESPONSE_BYTES = 64 * 1024
private const val PAIRING_CONNECT_TIMEOUT_MS = 2_000
private const val PAIRING_READ_TIMEOUT_MS = 2_000
private val PAIRING_TOKEN = Regex("^[A-Za-z0-9_-]{43}$")

/**
 * Decode the backend ticket payload.
 *
 * @param data - envelope `data` object.
 * @returns the ticket, or `null` when the ticket is absent.
 */
internal fun parsePairTicket(data: JSONObject?): PairTicket? {
    val ticket = data?.optString("ticket", "").orEmpty()
    if (ticket.isEmpty() || ticket.length > 8_192) return null
    return PairTicket(ticket, normalizeEpochMillis(data?.opt("expiresAt")))
}

/**
 * Decode the credential a computer returned after redeem or approval.
 *
 * @param value - response object.
 * @param expectedOrigin - the exact origin the request was sent to.
 * @returns the credential, or `null` when a field is missing or bound elsewhere.
 */
internal fun parsePhoneCredential(value: JSONObject?, expectedOrigin: GatewayOrigin): PhoneCredential? {
    if (value == null) return null
    val token = value.opt("token") as? String ?: return null
    val origin = value.opt("origin") as? String ?: return null
    val host = value.opt("host") as? String ?: return null
    if (!PAIRING_TOKEN.matches(token)) return null
    if (origin != expectedOrigin.serialized || host != expectedOrigin.authority) return null
    return PhoneCredential(token, origin, host)
}

/** Interpret a non-200 status without leaking its payload. */
internal fun pairingFailureForStatus(status: Int): DirectoryPairingFailureKind = when (status) {
    HttpURLConnection.HTTP_UNAUTHORIZED -> DirectoryPairingFailureKind.UNAUTHORIZED
    409 -> DirectoryPairingFailureKind.OFFLINE
    HttpURLConnection.HTTP_FORBIDDEN -> DirectoryPairingFailureKind.REJECTED
    404 -> DirectoryPairingFailureKind.REJECTED
    429 -> DirectoryPairingFailureKind.RATE_LIMITED
    in 500..599 -> DirectoryPairingFailureKind.SERVER
    else -> DirectoryPairingFailureKind.REJECTED
}

/**
 * The two unauthenticated directory endpoints on the computer's HTTPS listener.
 *
 * Requests pin the leaf fingerprint reported by the backend and never reuse a
 * token on another origin; tokens and tickets are not logged or placed in URLs.
 */
internal class DirectoryPairingApi : DirectoryPairingTransport {
    /**
     * Redeem one ticket on one candidate origin.
     *
     * @param origin - exact origin the request is sent to.
     * @param trust - pinned server identity for this origin.
     * @param ticket - backend ticket text.
     * @param phoneDeviceId - stable phone id.
     * @param phoneName - user-visible phone name.
     * @param phonePublicKey - base64url P-256 SPKI.
     * @param timestamp - current epoch milliseconds.
     * @param signature - base64url DER signature over [redeemPayload].
     * @returns a granted credential or a pending approval.
     */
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
        val body = JSONObject()
            .put("ticket", ticket)
            .put("phoneDeviceId", phoneDeviceId)
            .put("phoneName", phoneName)
            .put("phonePublicKey", phonePublicKey)
            .put("timestamp", timestamp)
            .put("signature", signature)
        val response = post(origin, trust, "/mobile-access/directory/redeem", body)
        return when (response.status) {
            200 -> RedeemResult.Granted(
                parsePhoneCredential(response.json, origin)
                    ?: throw DirectoryPairingFailure(DirectoryPairingFailureKind.INVALID_RESPONSE),
            )
            202 -> {
                val approvalId = response.json?.opt("approvalId") as? String
                if (approvalId.isNullOrEmpty() || approvalId.length > 128) {
                    throw DirectoryPairingFailure(DirectoryPairingFailureKind.INVALID_RESPONSE)
                }
                RedeemResult.Pending(approvalId, normalizeEpochMillis(response.json.opt("expiresAt")))
            }
            else -> throw DirectoryPairingFailure(pairingFailureForStatus(response.status))
        }
    }

    /**
     * Poll one pending approval.
     *
     * @param origin - exact origin the redeem used.
     * @param trust - pinned server identity for this origin.
     * @param approvalId - id returned by [redeem].
     */
    override fun approvalStatus(
        origin: GatewayOrigin,
        trust: DirectoryServerTrust,
        approvalId: String,
    ): DirectoryApprovalResult {
        val response = post(
            origin,
            trust,
            "/mobile-access/directory/approval-status",
            JSONObject().put("approvalId", approvalId),
        )
        if (response.status == 404) return DirectoryApprovalResult.Missing
        if (response.status != 200) throw DirectoryPairingFailure(pairingFailureForStatus(response.status))
        return when (response.json?.opt("status") as? String) {
            "pending" -> DirectoryApprovalResult.Pending
            "approved" -> parsePhoneCredential(response.json, origin)
                ?.let { DirectoryApprovalResult.Approved(it) } ?: DirectoryApprovalResult.Missing
            "denied" -> DirectoryApprovalResult.Denied
            "expired" -> DirectoryApprovalResult.Expired
            else -> throw DirectoryPairingFailure(DirectoryPairingFailureKind.INVALID_RESPONSE)
        }
    }

    private class PairingResponse(val status: Int, val json: JSONObject?)

    private fun post(
        origin: GatewayOrigin,
        trust: DirectoryServerTrust,
        path: String,
        body: JSONObject,
    ): PairingResponse {
        val connection = try {
            URL(origin.serialized + path).openConnection() as HttpsURLConnection
        } catch (error: IOException) {
            throw DirectoryPairingFailure(DirectoryPairingFailureKind.NETWORK, error)
        }
        try {
            connection.sslSocketFactory = DirectoryTls.socketFactory(trust)
            DirectoryTls.hostnameVerifier(trust)?.let { connection.hostnameVerifier = it }
            connection.requestMethod = "POST"
            connection.connectTimeout = PAIRING_CONNECT_TIMEOUT_MS
            connection.readTimeout = PAIRING_READ_TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.doOutput = true
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            connection.setRequestProperty("Origin", origin.serialized)
            connection.setRequestProperty("Sec-Fetch-Site", "same-origin")
            connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val text = readBounded(if (status >= 400) connection.errorStream else connection.inputStream)
            val json = text?.takeIf { it.isNotEmpty() }?.let {
                try {
                    JSONObject(it)
                } catch (_: JSONException) {
                    null
                }
            }
            if (status >= 300 && status != 404 && json == null) {
                // A non-JSON error page is still a definitive HTTP status.
                return PairingResponse(status, null)
            }
            return PairingResponse(status, json)
        } catch (error: DirectoryPairingFailure) {
            throw error
        } catch (error: SocketTimeoutException) {
            throw DirectoryPairingFailure(DirectoryPairingFailureKind.TIMEOUT, error)
        } catch (error: SSLException) {
            throw DirectoryPairingFailure(DirectoryPairingFailureKind.TLS, error)
        } catch (error: IOException) {
            throw DirectoryPairingFailure(DirectoryPairingFailureKind.NETWORK, error)
        } finally {
            connection.disconnect()
        }
    }

    private fun readBounded(stream: InputStream?): String? {
        if (stream == null) return null
        return stream.use {
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(8 * 1024)
            while (true) {
                val read = it.read(buffer)
                if (read < 0) break
                output.write(buffer, 0, read)
                if (output.size() > MAX_PAIRING_RESPONSE_BYTES) return null
            }
            output.toString(Charsets.UTF_8.name())
        }
    }
}

/**
 * Normalize a backend timestamp to epoch milliseconds.
 *
 * @param raw - numeric value in either seconds or milliseconds.
 * @returns epoch milliseconds, or `0` when absent.
 */
internal fun normalizeEpochMillis(raw: Any?): Long {
    val value = when (raw) {
        is Number -> raw.toLong()
        is String -> raw.toLongOrNull()
        else -> null
    } ?: return 0L
    if (value <= 0L) return 0L
    return if (value < 100_000_000_000L) value * 1_000L else value
}
