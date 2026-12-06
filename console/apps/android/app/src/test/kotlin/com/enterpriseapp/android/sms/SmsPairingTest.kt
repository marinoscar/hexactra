package com.enterpriseapp.android.sms

import com.enterpriseapp.android.sms.SmsPairing.State
import com.enterpriseapp.android.sms.SmsPairing.Step
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import java.io.File

/** #1381: the owner leaves the screen for the approval page; the pairing must survive it and a second tap must not start another flow. */
class SmsPairingTest {
    @Test fun `a registered phone is only switched on`() {
        assertEquals(Step.ENABLE, SmsPairing.next(paired = true, hasDevice = true, state = State.Idle))
    }

    @Test fun `a tap while waiting reopens the same approval, never a new flow`() {
        assertEquals(Step.REOPEN, SmsPairing.next(paired = false, hasDevice = false, state = State.Waiting("ABCD-EFGH", "https://x/device")))
        assertEquals(Step.REOPEN, SmsPairing.next(paired = true, hasDevice = false, state = State.Registering))
    }

    @Test fun `a stored token without a phone registers it, with no new approval`() {
        assertEquals(Step.REGISTER, SmsPairing.next(paired = true, hasDevice = false, state = State.Idle))
        assertEquals(Step.REGISTER, SmsPairing.next(paired = true, hasDevice = false, state = State.Failed("x")))
    }

    @Test fun `nothing stored starts the device flow`() {
        assertEquals(Step.START, SmsPairing.next(paired = false, hasDevice = false, state = State.Idle))
        assertEquals(Step.START, SmsPairing.next(paired = false, hasDevice = false, state = State.Failed("expired")))
    }

    @Test fun `the screen holds no pairing of its own`() {
        val screen = File("src/main/kotlin/com/enterpriseapp/android/sms/SmsCodesActivity.kt").readText()
        assertFalse(screen.contains(".pair {"))
        assertFalse(screen.contains("pairing().pair"))
    }
}
