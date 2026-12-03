package com.enterpriseapp.android.sms

/**
 * Sign-in codes from text messages (E59.4, #1295; console docs/phone-codes.md): the rules the phone applies before anything leaves it.
 * Pure Kotlin (no Android types), so the JVM unit tests cover all of it.
 *
 * - A message is looked at only when the owner turned "Let Hexactra read sign-in codes from text messages" on, and only while it arrives.
 * - The code is taken out of the message here, on the phone. The message itself, its sender and its time never leave the phone.
 * - The message must name the site that asks (the console's pending code question: its registrable domain and its names), and arrive
 *   at most [LEAD_MS] before and [WINDOW_MS] after the run asked. Exactly one question must match: two match, nothing is sent.
 */
object SmsCodeRules {
    /** A message arriving more than this after the run asked is not its answer. */
    const val WINDOW_MS: Long = 10 * 60_000L

    /** The site sends the text when the agent clicks "Text me a code"; the question follows a little later. */
    const val LEAD_MS: Long = 2 * 60_000L

    /** How long the phone keeps looking for the question a code belongs to, after the message arrived. Then it is forgotten. */
    const val HOLD_MS: Long = 2 * 60_000L

    /** Longest message looked at (a text is short; a longer body is cut). */
    private const val MAX_TEXT = 2_000

    private val KEYWORD = Regex(
        "(verification|verify|security|one[- ]?time|sign[- ]?in|log[- ]?in|login|access|confirmation|confirm|passcode|otp|pin|code)",
        RegexOption.IGNORE_CASE,
    )
    private val DIGITS = Regex("""(?<![\w.,/-])(\d{4,8})(?![\w,/-]|\.\d)""")
    private val MIXED = Regex("""(?<![\w-])([A-Z0-9]{6,8})(?![\w-])""")
    private val GOOGLE_STYLE = Regex("""(?<![\w-])[A-Z]-(\d{4,8})(?![\w-])""")
    private val YEAR = Regex("""^(19|20)\d\d$""")

    /**
     * The one-time code in a text message, or null. The first 4–8 digit number (or 6–8 capital letters and digits with a digit) within
     * 200 characters after a word such as "code", "verification" or "one-time"; else, in a message that has such a word, the first 4–8
     * digit number anywhere ("123456 is your Marriott code", "G-123456"). A year, a price, a date or a phone number is not a code.
     */
    fun extractCode(message: String): String? {
        val text = message.take(MAX_TEXT)
        if (!KEYWORD.containsMatchIn(text)) return null
        for (kw in KEYWORD.findAll(text)) {
            val window = text.substring(kw.range.first, minOf(text.length, kw.range.first + 200))
            candidate(window)?.let { return it }
        }
        GOOGLE_STYLE.find(text)?.let { return it.groupValues[1] }
        return DIGITS.findAll(text).map { it.groupValues[1] }.firstOrNull { !YEAR.matches(it) }
    }

    private fun candidate(window: String): String? {
        GOOGLE_STYLE.find(window)?.let { return it.groupValues[1] }
        DIGITS.findAll(window).map { it.groupValues[1] }.firstOrNull { !YEAR.matches(it) }?.let { return it }
        return MIXED.findAll(window).map { it.groupValues[1] }.firstOrNull { c -> c.any { it.isDigit() } && !c.all { it.isDigit() } }
    }

    /**
     * Whether a message names the site: its registrable domain ("att.com") anywhere, or one of its names as a whole word ("AT&T" reads
     * as "att"; "attempt" does not). Case does not matter.
     */
    fun namesSite(message: String, site: String, names: List<String>): Boolean {
        val lower = message.take(MAX_TEXT).lowercase()
        if (site.isNotBlank() && lower.contains(site.lowercase())) return true
        val words = lower.replace("&", "").replace("'", "").split(Regex("[^a-z0-9]+")).filter { it.isNotEmpty() }.toSet()
        return names.any { n -> val name = n.lowercase(); name.length >= 3 && !name.contains('.') && name in words }
    }

    /** What to do with a message and the console's pending code questions. */
    sealed interface Decision {
        /** Send [code] for [questionId] (and nothing else). */
        data class Answer(val questionId: String, val site: String, val code: String) : Decision

        /** No code in the message: it is not looked at again. */
        data object NoCode : Decision

        /** No pending question of a site the message names, in its window: wait for one a little longer, or forget it. */
        data object NoMatch : Decision

        /** More than one question matches: nothing is sent (the owner answers in the Inbox). */
        data object Ambiguous : Decision
    }

    /** Decides for one message, received at [receivedAtMs], against the pending questions read from the console at [nowMs]. */
    fun decide(message: String, receivedAtMs: Long, pending: List<PendingCode>, nowMs: Long): Decision {
        val code = extractCode(message) ?: return Decision.NoCode
        val matching = pending.filter { p ->
            receivedAtMs >= p.askedAtMs - LEAD_MS &&
                receivedAtMs <= p.askedAtMs + WINDOW_MS &&
                nowMs <= p.askedAtMs + WINDOW_MS &&
                namesSite(message, p.site, p.names)
        }
        return when (matching.size) {
            0 -> Decision.NoMatch
            1 -> Decision.Answer(matching[0].questionId, matching[0].site, code)
            else -> Decision.Ambiguous
        }
    }
}

/** One code question the phone may answer, as `GET /api/phone-codes/pending` lists it. */
data class PendingCode(val questionId: String, val site: String, val names: List<String>, val askedAtMs: Long)
