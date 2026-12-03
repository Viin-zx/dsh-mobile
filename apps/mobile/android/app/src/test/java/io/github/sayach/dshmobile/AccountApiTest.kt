package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.json.JSONObject

class AccountApiTest {
    @Test
    fun parsesTheUniversalEnvelope() {
        val envelope = parseAccountEnvelope("""{"code":200,"msg":"ok","data":{"accessToken":"t"},"errorCode":""}""")

        assertEquals(200, envelope?.code)
        assertEquals("ok", envelope?.message)
        assertEquals("t", envelope?.data?.optString("accessToken"))
        assertNull(envelope?.errorCode)
        assertNull(parseAccountEnvelope("<html>"))
        assertNull(parseAccountEnvelope("""{"msg":"missing code"}"""))
    }

    @Test
    fun parsesLoginSessionsWithStringOrNumericUserIds() {
        val session = parseAccountSession(
            JSONObject("""{"accessToken":"token","user":{"userId":"42","maskedPhone":"138****8000","nickname":"Mio"}}"""),
        )

        assertEquals("token", session?.accessToken)
        assertEquals("42", session?.user?.userId)
        assertEquals("138****8000", session?.user?.maskedPhone)
        assertEquals("Mio", session?.user?.nickname)
        assertEquals(
            "7",
            parseAccountSession(JSONObject("""{"accessToken":"token","user":{"userId":7}}"""))?.user?.userId,
        )
        assertNull(parseAccountSession(JSONObject("""{"user":{"userId":"42"}}""")))
        assertNull(parseAccountSession(JSONObject("""{"accessToken":"token"}""")))
        assertNull(parseAccountSession(JSONObject("""{"accessToken":"token","user":{}}""")))
    }

    @Test
    fun jsonNullProfileFieldsNeverBecomeTheWordNull() {
        val session = parseAccountSession(
            JSONObject("""{"accessToken":"token","user":{"userId":"42","maskedPhone":null,"nickname":null}}"""),
        )

        assertEquals("", session?.user?.maskedPhone)
        assertEquals("", session?.user?.nickname)
        assertEquals("", accountProfileText("  "))
    }

    @Test
    fun requiresAnSmsRequestIdAndKeepsTheServerRetryDelay() {
        assertEquals(
            SmsChallenge("sms_1", 30),
            parseSmsChallenge(JSONObject("""{"smsRequestId":"sms_1","retryAfterSeconds":30}""")),
        )
        assertEquals(60, parseSmsChallenge(JSONObject("""{"smsRequestId":"sms_1"}"""))?.retryAfterSeconds)
        assertNull(parseSmsChallenge(JSONObject("""{"retryAfterSeconds":30}""")))
    }

    @Test
    fun parsesComputersInServerOrderAndSkipsBlankOrigins() {
        val computers = parseDirectoryComputers(
            JSONObject(
                """
                {"devices":[
                  {"deviceId":"a","name":"Desk","platform":"win32","online":true,"lastSeenAt":10,
                   "clientVersion":"0.1.9","tlsFingerprint":"sha256:AB",
                   "relay":{"publicUrl":"https://a.relay.example","subdomain":"a"},
                   "origins":[{"url":"https://192.168.1.2:3443","kind":"lan","stable":false},{"url":"","kind":"lan"}]},
                  {"deviceId":"b","platform":"darwin","online":false}
                ]}
                """.trimIndent(),
            ),
        )

        assertEquals(listOf("a", "b"), computers?.map { it.deviceId })
        assertEquals("Desk", computers?.get(0)?.name)
        assertEquals(true, computers?.get(0)?.online)
        assertEquals("https://a.relay.example", computers?.get(0)?.relayPublicUrl)
        assertEquals("a", computers?.get(0)?.relaySubdomain)
        assertEquals(1, computers?.get(0)?.origins?.size)
        assertEquals("lan", computers?.get(0)?.origins?.get(0)?.kind)
        assertEquals(false, computers?.get(1)?.online)
        assertEquals(null, computers?.get(1)?.relayPublicUrl)
        assertNull(parseDirectoryComputers(JSONObject("""{"serverTime":1}""")))
        assertNull(parseDirectoryComputers(JSONObject("""{"devices":[{"name":"no id"}]}""")))
    }

    @Test
    fun mapsBusinessCodesBeforeHttpStatus() {
        assertEquals(
            AccountFailureKind.ACCOUNT_INACTIVE,
            accountFailureFor(403, AccountEnvelope(403, "", null, "dev/account-inactive")).kind,
        )
        assertEquals(
            AccountFailureKind.DEVICE_NOT_FOUND,
            accountFailureFor(400, AccountEnvelope(400, "", null, "dev/not-found")).kind,
        )
        assertEquals(
            AccountFailureKind.DEVICE_OFFLINE,
            accountFailureFor(409, AccountEnvelope(409, "", null, "dev/offline")).kind,
        )
        assertEquals(
            AccountFailureKind.BAD_CREDENTIALS,
            accountFailureFor(400, AccountEnvelope(400, "", null, "AUTH_BAD_SMS_CODE")).kind,
        )
        assertEquals(AccountFailureKind.UNAUTHORIZED, accountFailureFor(401, null).kind)
        assertEquals(AccountFailureKind.RATE_LIMITED, accountFailureFor(429, null).kind)
        assertEquals(AccountFailureKind.SERVER, accountFailureFor(503, null).kind)
        assertEquals(AccountFailureKind.INVALID_RESPONSE, accountFailureFor(400, null).kind)
    }

    @Test
    fun reportsLastSeenAsWholeUnits() {
        val now = 1_700_000_000_000L

        assertNull(lastSeenAge(0L, now))
        assertEquals(LastSeenAge(LastSeenUnit.JUST_NOW, 0), lastSeenAge(now - 30_000L, now))
        assertEquals(LastSeenAge(LastSeenUnit.MINUTES, 5), lastSeenAge(now - 5 * 60_000L, now))
        assertEquals(LastSeenAge(LastSeenUnit.HOURS, 2), lastSeenAge(now - 2 * 3_600_000L, now))
        assertEquals(LastSeenAge(LastSeenUnit.DAYS, 3), lastSeenAge(now - 3 * 86_400_000L, now))
        assertEquals(LastSeenAge(LastSeenUnit.JUST_NOW, 0), lastSeenAge(now + 1_000L, now))
    }
}
