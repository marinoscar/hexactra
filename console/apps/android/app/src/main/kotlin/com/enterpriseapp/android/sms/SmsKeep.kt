package com.enterpriseapp.android.sms

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build

/**
 * Android removes a permission from an app the owner has not opened for a few months ("Manage app if unused", on by default). The app
 * runs in the background only when a text arrives, so Android may count it unused and take `RECEIVE_SMS` away: codes would silently stop
 * (#1381). The screen offers Android's own setting; the owner switches it off there. Nothing is changed for them.
 */
object SmsKeep {
    /** True when Android may still remove the permission (Android 11 and later, and the owner has not exempted the app). */
    fun mayBeRemoved(context: Context): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !context.packageManager.isAutoRevokeWhitelisted

    fun open(activity: Activity) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        val intent = Intent(Intent.ACTION_AUTO_REVOKE_PERMISSIONS, Uri.fromParts("package", activity.packageName, null))
        runCatching { activity.startActivity(intent) }
    }
}
