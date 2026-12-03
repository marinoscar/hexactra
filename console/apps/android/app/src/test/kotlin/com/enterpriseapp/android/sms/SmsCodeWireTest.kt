package com.enterpriseapp.android.sms

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test

/** E59.4: what leaves the phone is the question's id, its site and the code: never the message, its sender or its time. */
class SmsCodeWireTest {
    @Test fun `the answer is the code alone, bound to one question and its site`() {
        val body = SmsCodeWire.answerBody(SmsCodeRules.Decision.Answer("q-1", "att.com", "482913"))
        assertEquals(setOf("questionId", "site", "code"), body.keys)
        assertEquals("482913", body.getValue("code").jsonPrimitive.content)
        assertEquals("q-1", body.getValue("questionId").jsonPrimitive.content)
        assertEquals(setOf("label"), SmsCodeWire.registerBody("Pixel 9").keys)
    }

    @Test fun `reads the pending code questions and skips malformed rows`() {
        val json = Json.parseToJsonElement(
            """[{"questionId":"q-1","site":"att.com","names":["att.com","att"],"askedAt":"2026-12-03T10:00:00.000Z"},
                {"questionId":"q-2","site":"x.com"},{"nope":true}]""",
        )
        assertEquals(listOf(PendingCode("q-1", "att.com", listOf("att.com", "att"), 1_796_292_000_000L)), SmsCodeWire.parsePending(json))
        assertEquals(emptyList<PendingCode>(), SmsCodeWire.parsePending(Json.parseToJsonElement("{}")))
        assertEquals("d-1", SmsCodeWire.deviceId(Json.parseToJsonElement("""{"id":"d-1","label":"Pixel"}""")))
    }
}
