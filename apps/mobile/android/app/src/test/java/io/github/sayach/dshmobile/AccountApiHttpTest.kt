package io.github.sayach.dshmobile

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test

class AccountApiHttpTest {
    private data class RecordedRequest(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: String,
    )

    private lateinit var server: HttpServer
    private lateinit var baseUrl: String
    private val requests = mutableListOf<RecordedRequest>()
    private var responder: (HttpExchange) -> Unit = { it.respond(200, """{"code":200,"data":{}}""") }

    @Before
    fun startServer() {
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        baseUrl = "http://127.0.0.1:${server.address.port}/prod-api/"
        server.createContext("/") { exchange ->
            requests.add(
                RecordedRequest(
                    method = exchange.requestMethod,
                    path = exchange.requestURI.path,
                    headers = exchange.requestHeaders.entries.associate { it.key.lowercase() to it.value.first() },
                    body = exchange.requestBody.use { it.readBytes().toString(Charsets.UTF_8) },
                ),
            )
            responder(exchange)
            exchange.close()
        }
        server.start()
    }

    @After
    fun stopServer() {
        server.stop(0)
    }

    private fun HttpExchange.respond(status: Int, body: String) {
        val bytes = body.toByteArray()
        responseHeaders.add("Content-Type", "application/json")
        sendResponseHeaders(status, bytes.size.toLong())
        responseBody.use { it.write(bytes) }
    }

    private fun api() = AccountApi(baseUrl, deviceId = "phone-device")

    @Test
    fun smsRequestsUseTheBusinessPrefixAndClientHeaders() {
        responder = {
            it.respond(200, """{"code":200,"data":{"smsRequestId":"sms_1","retryAfterSeconds":30}}""")
        }

        val challenge = api().requestSmsCode("13800138000")

        assertEquals("sms_1", challenge.smsRequestId)
        assertEquals(30, challenge.retryAfterSeconds)
        val request = requests.single()
        assertEquals("POST", request.method)
        assertEquals("/prod-api/mio/client/v1/auth/sms/code", request.path)
        assertEquals("mauwork-mobile", request.headers["x-client"])
        assertEquals("phone-device", request.headers["x-device-id"])
        val body = JSONObject(request.body)
        assertEquals("+86", body.getString("countryCode"))
        assertEquals("13800138000", body.getString("mobile"))
        assertEquals("LOGIN", body.getString("scene"))
    }

    @Test
    fun loginAndDeviceListCarryTheTokenOnlyInTheHeader() {
        responder = { exchange ->
            val path = exchange.requestURI.path
            if (path.endsWith("/auth/login/sms")) {
                exchange.respond(
                    200,
                    """{"code":200,"data":{"accessToken":"token","user":{"userId":42,"maskedPhone":"138****8000","nickname":"Mio"}}}""",
                )
            } else {
                exchange.respond(
                    200,
                    """{"code":200,"data":{"devices":[{"deviceId":"a","name":"Desk","platform":"win32","online":true,"lastSeenAt":10}]}}""",
                )
            }
        }
        val api = api()

        val session = api.loginWithSms("13800138000", SmsChallenge("sms_1", 30), "123456")
        val computers = api.devices(session.accessToken)

        assertEquals("42", session.user.userId)
        assertEquals("a", computers.single().deviceId)
        val loginBody = JSONObject(requests[0].body)
        assertEquals("sms_1", loginBody.getString("smsRequestId"))
        assertEquals("123456", loginBody.getString("smsCode"))
        assertEquals("GET", requests[1].method)
        assertEquals("/prod-api/mio/client/v1/mobile/devices", requests[1].path)
        assertEquals("Bearer token", requests[1].headers["authorization"])
        assertFalse(requests[1].path.contains("token"))
    }

    @Test
    fun passwordLoginUsesThePasswordRoute() {
        responder = {
            it.respond(200, """{"code":200,"data":{"accessToken":"token","user":{"userId":"1"}}}""")
        }

        val session = api().loginWithPassword("13800138000", "secret")

        assertEquals("token", session.accessToken)
        val request = requests.single()
        assertEquals("/prod-api/mio/client/v1/auth/login/password", request.path)
        val body = JSONObject(request.body)
        assertEquals("+86", body.getString("countryCode"))
        assertEquals("13800138000", body.getString("mobile"))
        assertEquals("secret", body.getString("password"))
    }

    @Test
    fun businessCodesBecomeTypedFailures() {
        responder = {
            it.respond(409, """{"code":409,"msg":"offline","errorCode":"dev/offline"}""")
        }

        val failure = assertThrows(AccountFailure::class.java) { api().devices("token") }

        assertEquals(AccountFailureKind.DEVICE_OFFLINE, failure.kind)
    }

    @Test
    fun anExpiredTokenIsUnauthorized() {
        responder = {
            it.respond(401, """{"code":401,"msg":"invalid","errorCode":"TOKEN_INVALID"}""")
        }

        val failure = assertThrows(AccountFailure::class.java) { api().devices("token") }

        assertEquals(AccountFailureKind.UNAUTHORIZED, failure.kind)
    }

    @Test
    fun anHttp200EnvelopeCarriesTheEffectiveStatus() {
        responder = {
            it.respond(200, """{"code":401,"msg":"invalid"}""")
        }

        val failure = assertThrows(AccountFailure::class.java) { api().devices("token") }

        assertEquals(AccountFailureKind.UNAUTHORIZED, failure.kind)
    }

    @Test
    fun anHttp200EnvelopeKeepsTheErrorCodeMapping() {
        responder = {
            it.respond(200, """{"code":403,"msg":"inactive","errorCode":"dev/account-inactive"}""")
        }

        val failure = assertThrows(AccountFailure::class.java) { api().devices("token") }

        assertEquals(AccountFailureKind.ACCOUNT_INACTIVE, failure.kind)
        assertEquals("dev/account-inactive", failure.errorCode)
    }

    @Test
    fun removingAComputerSendsDeleteAndAcceptsNoContent() {
        responder = { exchange -> exchange.sendResponseHeaders(204, -1) }

        api().deleteDevice("token", "device-a")

        val request = requests.single()
        assertEquals("DELETE", request.method)
        assertEquals("/prod-api/mio/client/v1/mobile/devices/device-a", request.path)
        assertEquals("Bearer token", request.headers["authorization"])
        assertEquals("mauwork-mobile", request.headers["x-client"])
    }

    @Test
    fun removingAnUnknownComputerIsTyped() {
        responder = {
            it.respond(404, """{"code":404,"msg":"device not found","errorCode":"dev/not-found"}""")
        }

        val failure = assertThrows(AccountFailure::class.java) { api().deleteDevice("token", "gone") }

        assertEquals(AccountFailureKind.DEVICE_NOT_FOUND, failure.kind)
    }

    @Test
    fun logoutRevokesTheTokenOnTheBusinessPath() {
        api().logout("token")

        val request = requests.single()
        assertEquals("POST", request.method)
        assertEquals("/prod-api/mio/client/v1/auth/logout", request.path)
        assertEquals("Bearer token", request.headers["authorization"])
    }
}
