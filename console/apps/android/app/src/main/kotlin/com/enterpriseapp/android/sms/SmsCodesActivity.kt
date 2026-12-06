package com.enterpriseapp.android.sms

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import io.github.marinoscar.platform.android.core.PlatformIdentity
import io.github.marinoscar.platform.android.core.config.ServerConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * The permission screen (E59.4): "Let Hexactra read sign-in codes from text messages". Nothing is read until the owner turns it on here:
 * Android's own permission prompt for receiving text messages, then the owner approves this phone in the console (the device flow).
 * "Turn off" removes the phone on the console, revokes its token and stops looking at messages. Opened from the app's shortcut
 * ("Text-message codes") or the `<scheme>://sms-codes` link. Plain framework views, as the setup screen. The pairing itself is held by
 * [SmsPairing], not by this screen: the owner leaves it for the approval page and may come back to a new copy (#1381).
 */
class SmsCodesActivity : Activity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var codes: SmsCodes
    private lateinit var status: TextView
    private lateinit var turnOn: Button
    private lateinit var turnOff: Button
    private lateinit var keep: Button
    private var busy = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        codes = SmsCodes.from(this)
        val padding = (24 * resources.displayMetrics.density).toInt()
        val product = PlatformIdentity.productName
        val title = TextView(this).apply {
            text = "Sign-in codes from text messages"
            textSize = 24f
        }
        val help = TextView(this).apply {
            text = "When a run signs in to a site that texts you a code, $product can type that code for you.\n\n" +
                "• Only messages that arrive while this is on, and only within 10 minutes after a run asked for a code.\n" +
                "• The message must name the site that asked (AT&T, Marriott, …).\n" +
                "• The code is taken out of the message on this phone. Only the code is sent, for that one question. " +
                "The message, its sender and your other messages never leave the phone.\n" +
                "• The agent never sees the code: your browser types it.\n" +
                "• Anything that does not match stays in your Inbox, as before."
            textSize = 16f
            setPadding(0, padding / 2, 0, padding / 2)
        }
        status = TextView(this).apply {
            textSize = 16f
            setPadding(0, padding / 4, 0, padding / 2)
        }
        turnOn = Button(this).apply {
            text = "Let $product read sign-in codes from text messages"
            setOnClickListener { start() }
        }
        turnOff = Button(this).apply {
            text = "Turn off"
            setOnClickListener { stop() }
        }
        keep = Button(this).apply {
            text = "Keep this working when the app is unused"
            setOnClickListener { SmsKeep.open(this@SmsCodesActivity) }
        }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.TOP
            setPadding(padding, padding, padding, padding)
            addView(title)
            addView(help)
            addView(status)
            addView(turnOn)
            addView(turnOff)
            addView(keep)
        }
        setContentView(ScrollView(this).apply { addView(column) })
        render()
        scope.launch { SmsPairing.state.collect { render() } }
    }

    override fun onResume() {
        super.onResume()
        SmsPairing.screenInFront = true
        SmsCodesReturn.clear(this)
        if (!busy) render()
    }

    override fun onPause() {
        SmsPairing.screenInFront = false
        super.onPause()
    }

    /** Brought forward again (the pairing finished, or the notification was tapped): this same screen, showing the current state. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!busy) render()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private fun render(message: String? = null) {
        val on = codes.active()
        val pairing = SmsPairing.state.value
        val busy = this.busy || SmsPairing.busy()
        status.text = message ?: when {
            on -> "On. A code texted by the site a run is signing in to is typed for you."
            pairing is SmsPairing.State.Waiting ->
                "Approve this phone in ${PlatformIdentity.productName}. Check that it shows the code ${pairing.userCode}. " +
                    "Tap the button again to reopen the page."
            pairing is SmsPairing.State.Registering -> "Approved. Turning it on…"
            pairing is SmsPairing.State.Failed -> pairing.message
            codes.enabled && !codes.permissionGranted() -> "Android no longer allows this app to receive text messages. Turn it on again."
            else -> "Off. Nothing is read."
        }
        turnOn.isEnabled = !on && pairing !is SmsPairing.State.Registering && !this.busy
        turnOn.text = if (pairing is SmsPairing.State.Waiting) "Open the approval page again" else "Let ${PlatformIdentity.productName} read sign-in codes from text messages"
        turnOff.isEnabled = !busy && (codes.enabled || codes.tokens.isPaired)
        keep.visibility = if (on && SmsKeep.mayBeRemoved(this)) View.VISIBLE else View.GONE
    }

    /** The owner's tap: Android's permission first, then the pairing. */
    private fun start() {
        if (!ServerConfig.from(this).isConfigured) {
            render("Open ${PlatformIdentity.productName} once and enter your server's address first.")
            return
        }
        if (!codes.permissionGranted()) {
            requestPermissions(arrayOf(Manifest.permission.RECEIVE_SMS), REQUEST_SMS)
            return
        }
        pair()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_SMS) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) pair() else render("Android did not allow it. Nothing is read.")
    }

    /** The pairing runs in the app's process (SmsPairing), so leaving this screen for the approval page does not lose it (#1381). */
    private fun pair() {
        val app = applicationContext
        SmsPairing.start(app) { url ->
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
        }
        render()
    }

    private fun stop() {
        busy = true
        render("Turning off…")
        scope.launch {
            codes.enabled = false
            codes.pairing().unpair(forgetLocallyOnFailure = true)
            SmsPairing.clear()
            busy = false
            render()
        }
    }

    private companion object {
        const val REQUEST_SMS = 5_901
    }
}
