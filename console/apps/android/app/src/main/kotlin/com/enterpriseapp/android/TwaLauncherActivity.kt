package com.enterpriseapp.android

import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import com.enterpriseapp.android.sms.SmsCodesActivity
import io.github.marinoscar.platform.android.core.twa.TwaLauncher

/**
 * The launcher: everything comes from the platform's [TwaLauncher] (launch URL with
 * `?source=twa&appVersion=…&appVersionCode=…`, incoming https links on the server's host, the
 * setup screen while no server is configured). A native capability overrides `onAppOpen()` for
 * its debounced "app opened" work.
 */
class TwaLauncherActivity : TwaLauncher() {
    override fun setupActivity() = SetupActivity::class.java

    /** E59.4: the launcher icon's "Text-message codes" shortcut opens the permission screen (it reads nothing by itself). */
    override fun onAppOpen() {
        val shortcuts = getSystemService(ShortcutManager::class.java) ?: return
        val screen = ShortcutInfo.Builder(this, SHORTCUT_SMS_CODES)
            .setShortLabel("Text-message codes")
            .setLongLabel("Sign-in codes from text messages")
            .setIcon(Icon.createWithResource(this, R.mipmap.ic_launcher))
            .setIntent(Intent(Intent.ACTION_VIEW).setClass(this, SmsCodesActivity::class.java))
            .build()
        runCatching { shortcuts.setDynamicShortcuts(listOf(screen)) }
    }

    private companion object {
        const val SHORTCUT_SMS_CODES = "sms-codes"
    }
}
