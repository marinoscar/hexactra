package com.enterpriseapp.android.sms

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * #1458: once the owner approves the phone, the Text-message codes screen comes back (the same copy, not a second one), with a
 * notification that opens it where Android refuses the start from the background. The notification says only that the feature is on.
 */
class SmsCodesReturnTest {
    private val manifest = File("src/main/AndroidManifest.xml").readText()
    private val sms = File("src/main/kotlin/com/enterpriseapp/android/sms")

    @Test fun `the screen is reused when it is brought back`() {
        val activity = manifest.substringAfter("android:name=\".sms.SmsCodesActivity\"").substringBefore("</activity>")
        assertTrue(activity.contains("android:launchMode=\"singleTop\""))
        assertTrue(sms.resolve("SmsCodesReturn.kt").readText().contains("FLAG_ACTIVITY_REORDER_TO_FRONT"))
    }

    @Test fun `a successful pairing brings the screen back, and the screen withdraws the notification`() {
        val pairing = sms.resolve("SmsPairing.kt").readText()
        assertTrue(pairing.substringAfter("is PairingResult.Paired ->").substringBefore("is PairingResult.Failed").contains("comeBack(app)"))
        val activity = sms.resolve("SmsCodesActivity.kt").readText()
        assertTrue(activity.substringAfter("override fun onResume()").substringBefore("}").contains("SmsCodesReturn.clear(this)"))
    }

    @Test fun `the notification names no message, code or site`() {
        val source = sms.resolve("SmsCodesReturn.kt").readText()
        val texts = Regex("""set(ContentTitle|ContentText)\(("[^)]*")\)""").findAll(source).map { it.groupValues[2] }.toList()
        assertTrue(texts.size == 2)
        texts.forEach { assertFalse(it, Regex("""\$\{?(code|message|text|site|body)\b""").containsMatchIn(it)) }
    }
}
