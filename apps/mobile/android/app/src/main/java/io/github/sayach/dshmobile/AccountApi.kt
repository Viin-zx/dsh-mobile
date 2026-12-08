package io.github.sayach.dshmobile

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.URLEncoder
import javax.net.ssl.SSLException

/** Signed-in account as shown in settings; never carries tokens. */
internal data class AccountUser(val userId: String, val maskedPhone: String, val nickname: String)

/** Login result kept in the encrypted account slot. */
internal data class AccountSession(val accessToken: String, val user: AccountUser)

/** One SMS challenge; the request id is required for the subsequent login. */
internal data class SmsChallenge(val smsRequestId: String, val retryAfterSeconds: Int)

/** One address published by a registered computer. */
internal data class DirectoryOrigin(val url: String, val kind: String, val stable: Boolean)

/** One registered computer from `GET /mobile/devices`. */
internal data class DirectoryComputer(
    val deviceId: String,
    val name: String,
    val platform: String,
    val online: Boolean,
    val lastSeenAt: Long,
    val clientVersion: String,
    val tlsFingerprint: String,
    val relayPublicUrl: String?,
    val relaySubdomain: String?,
    val origins: List<DirectoryOrigin>,
)

/** Failure classes the login and computer-list screens distinguish. */
internal enum class AccountFailureKind {
    NETWORK,
    TIMEOUT,
    UNAUTHORIZED,
    BAD_CREDENTIALS,
    RATE_LIMITED,
    ACCOUNT_INACTIVE,
    DEVICE_NOT_FOUND,
    DEVICE_OFFLINE,
    SERVER,
    INVALID_RESPONSE,
}

/** Typed account API failure; server text stays out of user-facing copy. */
internal class AccountFailure(
    val kind: AccountFailureKind,
    val errorCode: String? = null,
    cause: Throwable? = null,
) : IOException(kind.name, cause)

/** Decoded universal business envelope. */
internal data class AccountEnvelope(
    val code: Int,
    val message: String,
    val data: JSONObject?,
    val errorCode: String?,
)

private const val MAX_RESPONSE_BYTES = 256 * 1024
private const val CONNECT_TIMEOUT_MS = 10_000
private const val READ_TIMEOUT_MS = 20_000

/**
 * Parse the universal business envelope.
 *
 * @param text - raw response body.
 * @returns the envelope, or `null` when the body is not a business response.
 */
internal fun parseAccountEnvelope(text: String): AccountEnvelope? {
    val root = try {
        JSONObject(text)
    } catch (_: JSONException) {
        return null
    }
    val code = root.optInt("code", -1)
    if (code == -1 && !root.has("code")) return null
    val data = root.opt("data")
    return AccountEnvelope(
        code = code,
        message = root.optString("msg", ""),
        data = data as? JSONObject,
        // JSON null arrives as the literal "null" through optString; treat it as absent.
        errorCode = root.optString("errorCode", "").takeIf { it.isNotEmpty() && it != "null" },
    )
}

/**
 * Map a non-success response to a failure the UI can localize.
 *
 * @param status - HTTP status.
 * @param envelope - parsed envelope, when the body was a business response.
 * @returns the failure kind and its business code.
 */
internal fun accountFailureFor(status: Int, envelope: AccountEnvelope?): AccountFailure {
    val errorCode = envelope?.errorCode
    val kind = when (errorCode) {
        "dev/account-inactive" -> AccountFailureKind.ACCOUNT_INACTIVE
        "dev/not-found" -> AccountFailureKind.DEVICE_NOT_FOUND
        "dev/offline" -> AccountFailureKind.DEVICE_OFFLINE
        "AUTH_BAD_CREDENTIALS", "AUTH_BAD_SMS_CODE", "AUTH_MOBILE_EXISTS" -> AccountFailureKind.BAD_CREDENTIALS
        else -> when (status) {
            HttpURLConnection.HTTP_UNAUTHORIZED -> AccountFailureKind.UNAUTHORIZED
            HttpURLConnection.HTTP_FORBIDDEN -> AccountFailureKind.ACCOUNT_INACTIVE
            429 -> AccountFailureKind.RATE_LIMITED
            in 500..599 -> AccountFailureKind.SERVER
            else -> AccountFailureKind.INVALID_RESPONSE
        }
    }
    return AccountFailure(kind, errorCode)
}

/**
 * Decode a login payload.
 *
 * @param data - envelope `data` object.
 * @returns the session, or `null` when required fields are missing.
 */
internal fun parseAccountSession(data: JSONObject?): AccountSession? {
    val token = data?.optString("accessToken", "").orEmpty()
    if (token.isEmpty() || token.length > 4_096) return null
    val user = parseAccountUser(data?.optJSONObject("user")) ?: return null
    return AccountSession(accessToken = token, user = user)
}

/**
 * Normalize optional profile text.
 *
 * `JSONObject.optString` renders a JSON null as the literal "null", so the sign-in
 * screen would otherwise display that word as the user's nickname.
 *
 * @param raw - value read through `optString`.
 * @returns trimmed text, or an empty string for null and blank placeholders.
 */
internal fun accountProfileText(raw: String): String =
    raw.trim().takeIf { it.isNotEmpty() && it != "null" }.orEmpty()

/**
 * Decode one user projection.
 *
 * @param user - user object from a login or `/users/me` payload.
 * @returns the user, or `null` when the numeric-or-string id is absent.
 */
internal fun parseAccountUser(user: JSONObject?): AccountUser? {
    if (user == null) return null
    val userId = when (val raw = user.opt("userId")) {
        is String -> raw
        is Number -> raw.toString()
        else -> ""
    }
    if (userId.isEmpty()) return null
    return AccountUser(
        userId = userId,
        maskedPhone = accountProfileText(user.optString("maskedPhone", "")),
        nickname = accountProfileText(user.optString("nickname", "")),
    )
}

/**
 * Decode the SMS challenge payload.
 *
 * @param data - envelope `data` object.
 * @returns the challenge, or `null` when the request id is absent.
 */
internal fun parseSmsChallenge(data: JSONObject?): SmsChallenge? {
    val requestId = data?.optString("smsRequestId", "").orEmpty()
    if (requestId.isEmpty()) return null
    return SmsChallenge(requestId, data?.optInt("retryAfterSeconds", 60) ?: 60)
}

/**
 * Decode the computer list.
 *
 * @param data - envelope `data` object.
 * @returns computers in server order, or `null` when the list is malformed.
 */
internal fun parseDirectoryComputers(data: JSONObject?): List<DirectoryComputer>? {
    val devices = data?.optJSONArray("devices") ?: return null
    val parsed = ArrayList<DirectoryComputer>(devices.length())
    for (index in 0 until devices.length()) {
        val entry = devices.optJSONObject(index) ?: return null
        val deviceId = entry.optString("deviceId", "")
        if (deviceId.isEmpty()) return null
        val relay = entry.optJSONObject("relay")
        val origins = ArrayList<DirectoryOrigin>()
        val rawOrigins = entry.optJSONArray("origins") ?: JSONArray()
        for (originIndex in 0 until rawOrigins.length()) {
            val origin = rawOrigins.optJSONObject(originIndex) ?: continue
            val url = origin.optString("url", "")
            if (url.isEmpty()) continue
            origins.add(
                DirectoryOrigin(
                    url = url,
                    kind = origin.optString("kind", ""),
                    stable = origin.optBoolean("stable", false),
                ),
            )
        }
        parsed.add(
            DirectoryComputer(
                deviceId = deviceId,
                name = entry.optString("name", ""),
                platform = entry.optString("platform", ""),
                online = entry.optBoolean("online", false),
                lastSeenAt = entry.optLong("lastSeenAt", 0L),
                clientVersion = entry.optString("clientVersion", ""),
                tlsFingerprint = entry.optString("tlsFingerprint", ""),
                relayPublicUrl = relay?.optString("publicUrl", "")?.takeIf { it.isNotEmpty() },
                relaySubdomain = relay?.optString("subdomain", "")?.takeIf { it.isNotEmpty() },
                origins = origins,
            ),
        )
    }
    return parsed
}

/**
 * Native HTTPS client for the Mauwork account backend and directory endpoints.
 *
 * The base URL stops before `/mio/client/v1`; every request appends that prefix.
 * Tokens travel only in the `Authorization` header and are never placed in URLs.
 */
internal class AccountApi(
    baseUrl: String,
    private val deviceId: String,
) {
    private val root = baseUrl.trimEnd('/') + "/mio/client/v1"

    /**
     * Request one SMS verification code.
     *
     * @param mobile - phone number in digits.
     * @returns the challenge needed for [loginWithSms].
     */
    fun requestSmsCode(mobile: String): SmsChallenge = post(
        "/auth/sms/code",
        JSONObject().put("countryCode", "+86").put("mobile", mobile).put("scene", "LOGIN"),
    ) { envelope -> parseSmsChallenge(envelope.data) ?: invalidResponse() }

    /**
     * Log in with an SMS code.
     *
     * @param mobile - phone number in digits.
     * @param challenge - challenge returned by [requestSmsCode].
     * @param code - the received code.
     * @returns the signed-in session.
     */
    fun loginWithSms(mobile: String, challenge: SmsChallenge, code: String): AccountSession = post(
        "/auth/login/sms",
        JSONObject()
            .put("countryCode", "+86")
            .put("mobile", mobile)
            .put("smsRequestId", challenge.smsRequestId)
            .put("smsCode", code),
    ) { envelope -> parseAccountSession(envelope.data) ?: invalidResponse() }

    /**
     * Log in with a password.
     *
     * @param mobile - phone number in digits.
     * @param password - account password.
     * @returns the signed-in session.
     */
    fun loginWithPassword(mobile: String, password: String): AccountSession = post(
        "/auth/login/password",
        JSONObject().put("countryCode", "+86").put("mobile", mobile).put("password", password),
    ) { envelope -> parseAccountSession(envelope.data) ?: invalidResponse() }

    /**
     * List this account's registered computers.
     *
     * @param token - account access token.
     * @returns computers in server order.
     */
    fun devices(token: String): List<DirectoryComputer> = get("/mobile/devices", token) { envelope ->
        parseDirectoryComputers(envelope.data) ?: invalidResponse()
    }

    /**
     * Request one pairing ticket for a computer (plan §8.4).
     *
     * @param token - account access token.
     * @param hostDeviceId - backend device id of the computer to connect to.
     * @param phoneName - phone name shown in the desktop approval prompt.
     * @param phonePublicKey - base64url P-256 SPKI of the phone key.
     * @returns the ticket and its expiry.
     */
    fun pairTicket(
        token: String,
        hostDeviceId: String,
        phoneName: String,
        phonePublicKey: String,
    ): PairTicket = post(
        "/mobile/pair-tickets",
        JSONObject()
            .put("hostDeviceId", hostDeviceId)
            .put("phoneDeviceId", deviceId)
            .put("phoneName", phoneName)
            .put("phonePublicKey", phonePublicKey),
        token,
    ) { envelope -> parsePairTicket(envelope.data) ?: invalidResponse() }

    /**
     * Remove one registered computer from this account.
     *
     * The backend answers `204 No Content` on success, so no business envelope is expected.
     *
     * @param token - account access token.
     * @param deviceId - backend device id of the computer to remove.
     */
    fun deleteDevice(token: String, deviceId: String) {
        val encoded = URLEncoder.encode(deviceId, Charsets.UTF_8.name()).replace("+", "%20")
        execute("DELETE", "/mobile/devices/$encoded", null, token, allowEmptySuccess = true) { }
    }

    /**
     * Revoke this token on the server.
     *
     * @param token - account access token to revoke.
     */
    fun logout(token: String) {
        post("/auth/logout", JSONObject(), token) { }
    }

    private fun <T> get(path: String, token: String?, decode: (AccountEnvelope) -> T): T =
        execute("GET", path, null, token, decode = decode)

    private fun <T> post(path: String, body: JSONObject, token: String? = null, decode: (AccountEnvelope) -> T): T =
        execute("POST", path, body, token, decode = decode)

    private fun <T> execute(
        method: String,
        path: String,
        body: JSONObject?,
        token: String?,
        allowEmptySuccess: Boolean = false,
        decode: (AccountEnvelope) -> T,
    ): T {
        val connection = try {
            URL(root + path).openConnection() as HttpURLConnection
        } catch (error: IOException) {
            throw AccountFailure(AccountFailureKind.NETWORK, cause = error)
        }
        try {
            connection.requestMethod = method
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("x-client", "mauwork-mobile")
            connection.setRequestProperty("x-device-id", deviceId)
            if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val status = connection.responseCode
            if (allowEmptySuccess && status == HttpURLConnection.HTTP_NO_CONTENT) {
                return decode(AccountEnvelope(code = 200, message = "", data = null, errorCode = null))
            }
            val text = readBounded(if (status >= 400) connection.errorStream else connection.inputStream)
            val envelope = text?.let(::parseAccountEnvelope)
            if (status !in 200..299 || envelope == null || envelope.code != 200) {
                // The backend also reports failures through an HTTP-like envelope
                // code on a 200 response; treat it as the effective status.
                val effective = envelope?.code?.takeIf { it in 400..599 && status in 200..299 } ?: status
                throw accountFailureFor(effective, envelope)
            }
            return decode(envelope)
        } catch (error: AccountFailure) {
            throw error
        } catch (error: SocketTimeoutException) {
            throw AccountFailure(AccountFailureKind.TIMEOUT, cause = error)
        } catch (error: SSLException) {
            throw AccountFailure(AccountFailureKind.NETWORK, cause = error)
        } catch (error: IOException) {
            throw AccountFailure(AccountFailureKind.NETWORK, cause = error)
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
                if (output.size() > MAX_RESPONSE_BYTES) return null
            }
            output.toString(Charsets.UTF_8.name())
        }
    }

    private fun invalidResponse(): Nothing = throw AccountFailure(AccountFailureKind.INVALID_RESPONSE)
}

/**
 * Format a last-seen timestamp for the computer card.
 *
 * @param lastSeenAt - backend millisecond timestamp; `0` means never.
 * @param now - current wall-clock time.
 * @returns whole minutes, hours, or days ago; `null` when never seen.
 */
internal fun lastSeenAge(lastSeenAt: Long, now: Long): LastSeenAge? {
    if (lastSeenAt <= 0) return null
    val elapsed = (now - lastSeenAt).coerceAtLeast(0L)
    return when {
        elapsed < 60_000L -> LastSeenAge(LastSeenUnit.JUST_NOW, 0)
        elapsed < 3_600_000L -> LastSeenAge(LastSeenUnit.MINUTES, (elapsed / 60_000L).coerceAtLeast(1L))
        elapsed < 86_400_000L -> LastSeenAge(LastSeenUnit.HOURS, (elapsed / 3_600_000L).coerceAtLeast(1L))
        else -> LastSeenAge(LastSeenUnit.DAYS, (elapsed / 86_400_000L).coerceAtLeast(1L))
    }
}

/** Unit of a last-seen age, so the UI owns the localized wording. */
internal enum class LastSeenUnit { JUST_NOW, MINUTES, HOURS, DAYS }

/** Last-seen age with a unit and count. */
internal data class LastSeenAge(val unit: LastSeenUnit, val count: Long)
