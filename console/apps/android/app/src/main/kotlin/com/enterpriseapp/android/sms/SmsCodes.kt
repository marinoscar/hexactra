package com.enterpriseapp.android.sms

import android.Manifest
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import io.github.marinoscar.platform.android.core.PlatformIdentity
import io.github.marinoscar.platform.android.core.auth.EncryptedTokenStore
import io.github.marinoscar.platform.android.core.auth.TokenStore
import io.github.marinoscar.platform.android.core.config.ServerConfig
import io.github.marinoscar.platform.android.core.net.ApiClient
import io.github.marinoscar.platform.android.core.net.ApiError
import io.github.marinoscar.platform.android.core.net.ApiResult
import io.github.marinoscar.platform.android.core.pairing.ApiDeviceFlowTransport
import io.github.marinoscar.platform.android.core.pairing.ApiTokenRevoker
import io.github.marinoscar.platform.android.core.pairing.DeviceFlowPoller
import io.github.marinoscar.platform.android.core.pairing.DeviceInfo
import io.github.marinoscar.platform.android.core.pairing.PairingHook
import io.github.marinoscar.platform.android.core.pairing.PairingManager
import io.github.marinoscar.platform.android.core.util.AppInfo
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * The phone's side of sign-in codes from text messages (E59.4): the owner's switch, the pairing (the platform's device flow: a personal
 * access token the owner approves in the console, kept in the Keystore-encrypted token store) and the three calls to the console.
 */
class SmsCodes private constructor(private val context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences(PlatformIdentity.prefsName("sms_codes"), Context.MODE_PRIVATE)
    val tokens: TokenStore by lazy { EncryptedTokenStore.create(context) }
    private val api: ApiClient by lazy {
        ApiClient(
            baseUrlProvider = { ServerConfig.from(context).serverUrl },
            tokenProvider = { tokens.token },
            userAgent = DeviceInfo.userAgent(AppInfo.read(context).versionName),
        )
    }

    /** The owner turned it on here (and the console knows this phone). */
    var enabled: Boolean
        get() = prefs.getBoolean(KEY_ENABLED, false)
        set(value) {
            prefs.edit().putBoolean(KEY_ENABLED, value).apply()
        }

    /** Android's permission to receive text messages (asked only from the permission screen, after the owner's tap). */
    fun permissionGranted(): Boolean = context.checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED

    /** On, paired and allowed: only then is a message looked at. */
    fun active(): Boolean = enabled && tokens.isPaired && permissionGranted()

    /** The pairing for this capability: the device flow, then this phone registered as one that may answer codes. */
    fun pairing(): PairingManager {
        val transport = ApiDeviceFlowTransport(api)
        return PairingManager(
            transport = transport,
            poller = DeviceFlowPoller(transport),
            tokens = tokens,
            clientInfo = { DeviceInfo.clientInfo(context, "Text-message codes") },
            hook = Hook(),
            revoker = ApiTokenRevoker(api),
        )
    }

    private inner class Hook : PairingHook {
        override suspend fun register(installationId: String): ApiResult<String> {
            val label = DeviceInfo.clientInfo(context).deviceName
            return when (val r = api.post(SmsCodeWire.DEVICES, SmsCodeWire.registerBody(label), JsonObject.serializer(), JsonElement.serializer())) {
                is ApiResult.Success -> SmsCodeWire.deviceId(r.value)?.let { ApiResult.Success(it, r.httpStatus) }
                    ?: ApiResult.Failure(ApiError(ApiError.Kind.PARSE, r.httpStatus, message = "The console did not name this phone."))
                is ApiResult.Failure -> r
            }
        }

        /** Turning off removes the phone on the console and revokes the pairing's token, so nothing on the phone can answer any more. */
        override suspend fun unregister(deviceId: String): ApiResult<Unit> {
            val removed = api.delete("${SmsCodeWire.DEVICES}/$deviceId")
            tokens.tokenId?.let { ApiTokenRevoker(api).revoke(it) }
            return when (removed) {
                is ApiResult.Success -> ApiResult.Success(Unit, removed.httpStatus)
                is ApiResult.Failure -> removed
            }
        }

        override fun onForgotten() {
            enabled = false
        }
    }

    suspend fun pending(): ApiResult<List<PendingCode>> = when (val r = api.get(SmsCodeWire.PENDING, JsonElement.serializer())) {
        is ApiResult.Success -> ApiResult.Success(SmsCodeWire.parsePending(r.value), r.httpStatus)
        is ApiResult.Failure -> r
    }

    /** Sends the code, bound to its question and site: the whole upload. */
    suspend fun answer(answer: SmsCodeRules.Decision.Answer): ApiResult<JsonElement> =
        api.post(SmsCodeWire.ANSWERS, SmsCodeWire.answerBody(answer), JsonObject.serializer(), JsonElement.serializer())

    companion object {
        private const val KEY_ENABLED = "enabled"
        const val TAG = "SmsCodes"

        fun from(context: Context): SmsCodes = SmsCodes(context.applicationContext)
    }
}
