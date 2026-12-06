package com.enterpriseapp.android.sms

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import com.enterpriseapp.android.R
import io.github.marinoscar.platform.android.core.PlatformIdentity

/**
 * Back to the Text-message codes screen once the owner approved this phone (#1458). The approval happens in the console, so the app is in
 * the background when the pairing succeeds; the screen brings itself forward, and where Android does not allow that from the background,
 * this notification opens it instead. It says only that the feature is on: no message, no code, no site.
 */
object SmsCodesReturn {
    const val CHANNEL_ID = "sms_codes"
    const val NOTIFICATION_ID = 5_902

    /** The intent that shows the screen: the one already in the task, not a second copy. */
    fun screenIntent(context: Context): Intent =
        Intent(context, SmsCodesActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    /** Posts "Text-message codes are on"; nothing when notifications are not allowed (the screen says On whenever it is opened). */
    fun notifyOn(context: Context) {
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Text-message codes", NotificationManager.IMPORTANCE_DEFAULT))
        val open = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            screenIntent(context).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Text-message codes are on")
            .setContentText("${PlatformIdentity.productName} can type a sign-in code a site texts you. Tap to see it.")
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        runCatching { manager.notify(NOTIFICATION_ID, notification) }
    }

    /** Withdraws it: the screen is in front, so it has nothing left to say. */
    fun clear(context: Context) {
        context.getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
    }
}
