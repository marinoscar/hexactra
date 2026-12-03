package com.enterpriseapp.android.sms

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * E59.4: the narrowest permission that works. The app may receive a text as it arrives (RECEIVE_SMS, asked after the owner's tap) and never
 * reads the inbox (no READ_SMS); only Android may deliver the broadcast; and no log line of the feature carries a message or a code.
 */
class SmsPermissionTest {
    private val manifest = File("src/main/AndroidManifest.xml").readText()

    @Test fun `receives messages, never reads the inbox, and only Android may deliver one`() {
        assertTrue(manifest.contains("android.permission.RECEIVE_SMS"))
        assertFalse(manifest.contains("android.permission.READ_SMS"))
        assertFalse(manifest.contains("android.permission.SEND_SMS"))
        val receiver = manifest.substringAfter("android:name=\".sms.SmsCodeReceiver\"").substringBefore("</receiver>")
        assertTrue(receiver.contains("android:permission=\"android.permission.BROADCAST_SMS\""))
    }

    @Test fun `no log line of the feature names the message or the code`() {
        val sources = File("src/main/kotlin/com/enterpriseapp/android/sms").listFiles { f -> f.extension == "kt" }!!.toList()
        assertTrue(sources.isNotEmpty())
        val logLines = sources.flatMap { f -> f.readLines().filter { it.contains("PlatformLog.") }.map { "${f.name}: ${it.trim()}" } }
        assertTrue(logLines.isNotEmpty())
        val leaks = logLines.filter { Regex("""\$\{?(text|code|message|body|d\.code|answer\.code)\b""").containsMatchIn(it) }
        assertTrue("A log line names a message or a code:\n" + leaks.joinToString("\n"), leaks.isEmpty())
    }
}
