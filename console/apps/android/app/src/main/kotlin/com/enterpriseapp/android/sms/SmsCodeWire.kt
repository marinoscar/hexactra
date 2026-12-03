package com.enterpriseapp.android.sms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.time.Instant

/**
 * What the phone sends to the console and reads back (`/api/phone-codes`, E59.4). Pure, so the unit tests pin exactly what leaves the
 * phone: the answer is the question's id, its site (the console's own value, echoed) and the code. Never the message, its sender or time.
 */
object SmsCodeWire {
    const val DEVICES = "/api/phone-codes/devices"
    const val PENDING = "/api/phone-codes/pending"
    const val ANSWERS = "/api/phone-codes/answers"

    /** The body of `POST /api/phone-codes/answers`. */
    fun answerBody(answer: SmsCodeRules.Decision.Answer): JsonObject = buildJsonObject {
        put("questionId", answer.questionId)
        put("site", answer.site)
        put("code", answer.code)
    }

    /** The body of `POST /api/phone-codes/devices`: the phone's name, nothing else. */
    fun registerBody(label: String): JsonObject = buildJsonObject { put("label", label.take(100)) }

    /** The pending code questions of `GET /api/phone-codes/pending` (already unwrapped from the envelope). Malformed rows are skipped. */
    fun parsePending(element: JsonElement): List<PendingCode> {
        val rows = element as? JsonArray ?: return emptyList()
        return rows.mapNotNull { row ->
            val o = row as? JsonObject ?: return@mapNotNull null
            val id = o.string("questionId") ?: return@mapNotNull null
            val site = o.string("site") ?: return@mapNotNull null
            val asked = o.string("askedAt")?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() } ?: return@mapNotNull null
            val names = (o["names"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }.orEmpty()
            PendingCode(id, site, names, asked)
        }
    }

    /** The id of `POST /api/phone-codes/devices`'s answer. */
    fun deviceId(element: JsonElement): String? = (element as? JsonObject)?.string("id")

    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}
