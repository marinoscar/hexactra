package com.enterpriseapp.android.sms

import android.app.job.JobParameters
import android.app.job.JobService
import io.github.marinoscar.platform.android.core.net.ApiResult
import io.github.marinoscar.platform.android.core.util.PlatformLog
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Binds one text message's code to the console's pending code question it answers (E59.4). It reads the pending questions (sites only)
 * every [POLL_MS] until a question of a site the message names appears, for at most [SmsCodeRules.HOLD_MS] after the message arrived;
 * then it sends the code alone (question id, site, code) and stops. Nothing matched in time, two questions matched, or the console said
 * no: the code is forgotten and the question stays for the owner in the Inbox, as before.
 */
class SmsCodeJobService : JobService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var work: Job? = null

    override fun onStartJob(params: JobParameters): Boolean {
        val text = params.extras.getString(EXTRA_TEXT) ?: return false
        val receivedAt = params.extras.getLong(EXTRA_RECEIVED_AT, 0L).takeIf { it > 0 } ?: return false
        val codes = SmsCodes.from(this)
        if (!codes.active()) return false
        work = scope.launch {
            try {
                bind(codes, text, receivedAt)
            } finally {
                jobFinished(params, false)
            }
        }
        return true
    }

    private suspend fun bind(codes: SmsCodes, text: String, receivedAt: Long) {
        while (System.currentTimeMillis() <= receivedAt + SmsCodeRules.HOLD_MS) {
            when (val pending = codes.pending()) {
                is ApiResult.Failure -> {
                    // The console no longer knows this phone (turned off there, or the token revoked): stop looking at messages.
                    if (pending.error.httpStatus == 401 || pending.error.reason == "phone_not_paired") {
                        codes.enabled = false
                        PlatformLog.w(SmsCodes.TAG, "The console no longer accepts this phone's codes; turned off")
                        return
                    }
                }
                is ApiResult.Success -> when (val d = SmsCodeRules.decide(text, receivedAt, pending.value, System.currentTimeMillis())) {
                    is SmsCodeRules.Decision.Answer -> {
                        val sent = codes.answer(d)
                        PlatformLog.i(SmsCodes.TAG, if (sent is ApiResult.Success) "Answered a code question for ${d.site}" else "The console did not take the code for ${d.site}")
                        return
                    }
                    SmsCodeRules.Decision.Ambiguous -> {
                        PlatformLog.i(SmsCodes.TAG, "Two code questions match this text; left for the owner")
                        return
                    }
                    SmsCodeRules.Decision.NoCode -> return
                    SmsCodeRules.Decision.NoMatch -> Unit
                }
            }
            delay(POLL_MS)
        }
    }

    override fun onStopJob(params: JobParameters): Boolean {
        work?.cancel()
        return false
    }

    override fun onDestroy() {
        work?.cancel()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_TEXT = "text"
        const val EXTRA_RECEIVED_AT = "received_at"
        private const val POLL_MS = 8_000L
        private const val JOB_BASE = 0x5_15_0000

        /** One job per message (a few messages a minute apart never replace each other). */
        fun jobId(receivedAt: Long): Int = JOB_BASE + (receivedAt % 100_000L).toInt()
    }
}
