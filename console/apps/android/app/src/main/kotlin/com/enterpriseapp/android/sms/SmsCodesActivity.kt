package com.enterpriseapp.android.sms

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import io.github.marinoscar.platform.android.core.PlatformIdentity
import io.github.marinoscar.platform.android.core.config.ServerConfig
import io.github.marinoscar.platform.android.core.pairing.PairingEvent
import io.github.marinoscar.platform.android.core.pairing.PairingResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * The permission screen (E59.4): "Let Hexactra read sign-in codes from text messages". Nothing is read until the owner turns it on here:
 * Android's own permission prompt for receiving text messages, then the owner approves this phone in the console (the device flow).
 * "Turn off" removes the phone on the console, revokes its token and stops looking at messages. Opened from the app's shortcut
 * ("Text-message codes") or the `<scheme>://sms-codes` link. Plain framework views, as the setup screen.
 */
class SmsCodesActivity : Activity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var codes: SmsCodes
    private lateinit var status: TextView
    private lateinit var turnOn: Button
    private lateinit var turnOff: Button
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
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.TOP
            setPadding(padding, padding, padding, padding)
            addView(title)
            addView(help)
            addView(status)
            addView(turnOn)
            addView(turnOff)
        }
        setContentView(ScrollView(this).apply { addView(column) })
        render()
    }

    override fun onResume() {
        super.onResume()
        if (!busy) render()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private fun render(message: String? = null) {
        val on = codes.active()
        status.text = message ?: when {
            on -> "On. A code texted by the site a run is signing in to is typed for you."
            codes.enabled && !codes.permissionGranted() -> "Android no longer allows this app to receive text messages. Turn it on again."
            else -> "Off. Nothing is read."
        }
        turnOn.isEnabled = !busy && !on
        turnOff.isEnabled = !busy && (codes.enabled || codes.tokens.isPaired)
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

    private fun pair() {
        if (codes.tokens.isPaired && codes.tokens.deviceId != null) {
            codes.enabled = true
            render()
            return
        }
        busy = true
        render("Approve this phone in ${PlatformIdentity.productName}…")
        scope.launch {
            val result = codes.pairing().pair { event ->
                if (event is PairingEvent.CodeReady) {
                    runOnUiThread {
                        render("Approve this phone in ${PlatformIdentity.productName}. Check that it shows the code ${event.grant.userCode}.")
                        val url = event.grant.verificationUriComplete ?: event.grant.verificationUri
                        runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                    }
                }
            }
            busy = false
            when (result) {
                is PairingResult.Paired -> {
                    codes.enabled = true
                    render()
                }
                is PairingResult.Failed -> render(result.message)
            }
        }
    }

    private fun stop() {
        busy = true
        render("Turning off…")
        scope.launch {
            codes.enabled = false
            codes.pairing().unpair(forgetLocallyOnFailure = true)
            busy = false
            render()
        }
    }

    private companion object {
        const val REQUEST_SMS = 5_901
    }
}
