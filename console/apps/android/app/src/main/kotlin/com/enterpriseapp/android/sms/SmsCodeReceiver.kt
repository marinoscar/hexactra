package com.enterpriseapp.android.sms

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import android.provider.Telephony
import io.github.marinoscar.platform.android.core.util.PlatformLog

/**
 * Hears a text message as it arrives (E59.4), only while the owner has "Let Hexactra read sign-in codes from text messages" on. A message
 * with no code in it is dropped here, with no network call. A message with a code is handed to [SmsCodeJobService], which looks for the
 * console's pending code question of the site the message names for up to [SmsCodeRules.HOLD_MS], sends the code alone, and forgets it.
 * The message is never stored, logged or sent; the inbox is never read.
 */
class SmsCodeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val codes = SmsCodes.from(context)
        if (!codes.active()) return
        val parts = runCatching { Telephony.Sms.Intents.getMessagesFromIntent(intent) }.getOrNull() ?: return
        val text = parts.joinToString("") { it?.messageBody.orEmpty() }
        if (SmsCodeRules.extractCode(text) == null) return
        val receivedAt = System.currentTimeMillis()
        val extras = PersistableBundle().apply {
            putString(SmsCodeJobService.EXTRA_TEXT, text.take(2_000))
            putLong(SmsCodeJobService.EXTRA_RECEIVED_AT, receivedAt)
        }
        val job = JobInfo.Builder(SmsCodeJobService.jobId(receivedAt), ComponentName(context, SmsCodeJobService::class.java))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setExtras(extras)
        val scheduler = context.getSystemService(JobScheduler::class.java) ?: return
        val scheduled = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { scheduler.schedule(job.setExpedited(true).build()) }.getOrDefault(JobScheduler.RESULT_FAILURE)
                .takeIf { it == JobScheduler.RESULT_SUCCESS } ?: scheduler.schedule(job.setExpedited(false).build())
        } else {
            scheduler.schedule(job.build())
        }
        // Never the message or the code: only that one arrived.
        PlatformLog.i(SmsCodes.TAG, if (scheduled == JobScheduler.RESULT_SUCCESS) "A text with a code arrived; looking for the question it answers" else "Could not schedule the code lookup")
    }
}
