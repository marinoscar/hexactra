package com.enterpriseapp.android.sms

import android.content.Context
import io.github.marinoscar.platform.android.core.pairing.PairingEvent
import io.github.marinoscar.platform.android.core.pairing.PairingResult
import io.github.marinoscar.platform.android.core.util.PlatformLog
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * The pairing for text-message codes, held by the app's process rather than by the screen (#1381). The owner approves the phone in the
 * browser and comes back to a new copy of the screen (from the shortcut or the recents list); the old copy is gone. A poll held by the
 * screen died with it, so the approval was never collected and every tap started a new flow. Here one flow runs at a time and any copy
 * of the screen shows it.
 */
object SmsPairing {
    sealed interface State {
        data object Idle : State

        /** Waiting for the owner's approval in the console: the code the console shows and the page to approve it on. */
        data class Waiting(val userCode: String, val url: String) : State

        data object Registering : State

        data class Failed(val message: String) : State
    }

    /** What the owner's tap does, from what is stored and what is running. */
    enum class Step { ENABLE, REGISTER, REOPEN, START }

    fun next(paired: Boolean, hasDevice: Boolean, state: State): Step = when {
        paired && hasDevice -> Step.ENABLE
        state is State.Waiting -> Step.REOPEN
        state is State.Registering -> Step.REOPEN
        paired -> Step.REGISTER
        else -> Step.START
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val _state = MutableStateFlow<State>(State.Idle)
    val state: StateFlow<State> = _state

    /** Whether a copy of the screen is in front (set by the screen); the pairing usually ends while the owner is in the console. */
    @Volatile var screenInFront: Boolean = false

    private fun running(): Boolean = _state.value is State.Waiting || _state.value is State.Registering

    /** Starts the device flow, or registers a phone whose token is already stored. [open] shows the approval page. */
    fun start(context: Context, open: (String) -> Unit) {
        val app = context.applicationContext
        val codes = SmsCodes.from(context)
        when (next(codes.tokens.isPaired, codes.tokens.deviceId != null, _state.value)) {
            Step.ENABLE -> {
                codes.enabled = true
                _state.value = State.Idle
            }
            Step.REOPEN -> (_state.value as? State.Waiting)?.let { open(it.url) }
            Step.REGISTER -> {
                _state.value = State.Registering
                scope.launch { finish(app, codes, codes.pairing().register()) }
            }
            Step.START -> {
                _state.value = State.Registering
                scope.launch {
                    val result = codes.pairing().pair { event ->
                        when (event) {
                            is PairingEvent.CodeReady -> {
                                val url = event.grant.verificationUriComplete ?: event.grant.verificationUri
                                _state.value = State.Waiting(event.grant.userCode, url)
                                open(url)
                            }
                            PairingEvent.Registering -> _state.value = State.Registering
                            is PairingEvent.Progress -> Unit
                        }
                    }
                    finish(app, codes, result)
                }
            }
        }
    }

    private fun finish(app: Context, codes: SmsCodes, result: PairingResult) {
        when (result) {
            is PairingResult.Paired -> {
                codes.enabled = true
                _state.value = State.Idle
                PlatformLog.i(SmsCodes.TAG, "Text-message codes turned on")
                comeBack(app)
            }
            is PairingResult.Failed -> _state.value = State.Failed(result.message)
        }
    }

    /**
     * The owner approved the phone in the console, which is in front. Bring the screen back so they see **On** (#1458). Android may refuse
     * an activity start from the background; the notification, posted first, opens the screen then, and the screen withdraws it.
     */
    private fun comeBack(app: Context) {
        if (screenInFront) return
        SmsCodesReturn.notifyOn(app)
        runCatching { app.startActivity(SmsCodesReturn.screenIntent(app).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)) }
            .onFailure { PlatformLog.i(SmsCodes.TAG, "Text-message codes: the screen could not come forward; the notification opens it") }
    }

    /** After the owner reads a failure, or turns the feature off. Never stops a flow that is running. */
    fun clear() {
        if (!running()) _state.value = State.Idle
    }

    fun busy(): Boolean = running()
}
