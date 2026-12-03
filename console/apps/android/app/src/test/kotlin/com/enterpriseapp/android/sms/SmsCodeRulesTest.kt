package com.enterpriseapp.android.sms

import com.enterpriseapp.android.sms.SmsCodeRules.Decision
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** E59.4: the code is taken out on the phone, and sent only for one pending question of the site the message names, in its window. */
class SmsCodeRulesTest {
    private val att = "AT&T Free Msg: Your one-time passcode is 482913. It expires in 10 minutes. Don't share it with anyone."
    private val marriott = "Marriott Bonvoy: 731942 is your verification code. Do not share this code."
    private val asked = 1_800_000_000_000L
    private val attQ = PendingCode("q-att", "att.com", listOf("att.com", "att"), asked)
    private val marriottQ = PendingCode("q-mar", "marriott.com", listOf("marriott.com", "marriott"), asked)

    @Test fun `takes the code out of the owner's real sites' messages`() {
        assertEquals("482913", SmsCodeRules.extractCode(att))
        assertEquals("731942", SmsCodeRules.extractCode(marriott))
        assertEquals("123456", SmsCodeRules.extractCode("G-123456 is your Google verification code."))
        assertEquals("AB12CD", SmsCodeRules.extractCode("Your login code: AB12CD"))
        assertEquals("5521", SmsCodeRules.extractCode("Use 5521 to sign in to Example"))
    }

    @Test fun `a message without a code word, a year, a price, a date or a phone number is not a code`() {
        assertNull(SmsCodeRules.extractCode("Your order 482913 has shipped"))
        assertNull(SmsCodeRules.extractCode("Your code expires in 2026"))
        assertNull(SmsCodeRules.extractCode("Your access is ready: call 1-800-331-0500 or pay $1,250.00 by 12/31"))
        assertNull(SmsCodeRules.extractCode("Lunch at noon?"))
    }

    @Test fun `the message must name the site that asks, as a word`() {
        assertTrue(SmsCodeRules.namesSite(att, attQ.site, attQ.names))
        assertTrue(SmsCodeRules.namesSite("Your code is 1234. Questions? att.com/help", attQ.site, emptyList()))
        assertTrue(SmsCodeRules.namesSite(marriott, marriottQ.site, marriottQ.names))
        assertFalse(SmsCodeRules.namesSite(marriott, attQ.site, attQ.names))
        assertFalse(SmsCodeRules.namesSite("Your attempt failed: code 123456", attQ.site, attQ.names))
    }

    @Test fun `answers the one pending question of the site the message names`() {
        assertEquals(Decision.Answer("q-att", "att.com", "482913"), SmsCodeRules.decide(att, asked + 20_000, listOf(attQ, marriottQ), asked + 25_000))
        assertEquals(Decision.Answer("q-mar", "marriott.com", "731942"), SmsCodeRules.decide(marriott, asked + 20_000, listOf(attQ, marriottQ), asked + 25_000))
    }

    @Test fun `a message that arrives a little before the run asks still answers it`() {
        assertEquals(Decision.Answer("q-att", "att.com", "482913"), SmsCodeRules.decide(att, asked - 30_000, listOf(attQ), asked + 5_000))
        assertEquals(Decision.NoMatch, SmsCodeRules.decide(att, asked - SmsCodeRules.LEAD_MS - 1, listOf(attQ), asked + 5_000))
    }

    @Test fun `a hostile text cannot answer another site's question, an old one, or one it cannot tell apart`() {
        // A code from somewhere else for the AT&T question.
        assertEquals(Decision.NoMatch, SmsCodeRules.decide("Your verification code is 999999", asked + 10_000, listOf(attQ), asked + 10_000))
        assertEquals(Decision.NoMatch, SmsCodeRules.decide(marriott, asked + 10_000, listOf(attQ), asked + 10_000))
        // More than 10 minutes after the run asked.
        val late = asked + SmsCodeRules.WINDOW_MS + 1
        assertEquals(Decision.NoMatch, SmsCodeRules.decide(att, late, listOf(attQ), late))
        // Two AT&T questions at once: nothing is sent.
        assertEquals(Decision.Ambiguous, SmsCodeRules.decide(att, asked + 10_000, listOf(attQ, attQ.copy(questionId = "q-att-2")), asked + 10_000))
        // No code at all: nothing is looked up.
        assertEquals(Decision.NoCode, SmsCodeRules.decide("AT&T: your bill is ready", asked + 10_000, listOf(attQ), asked + 10_000))
    }
}
