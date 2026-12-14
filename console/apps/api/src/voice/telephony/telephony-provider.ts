// A telephony provider (E64.4, #1507; epic E64 #1503): the connection to the phone network (Telnyx first, E64.7). It places no call
// itself: it tells the call engine how to reach the network for one call (`dialConfig`) and checks its own set-up (`diagnose`).
//
// One file per provider under `telephony/providers/`, one line in `voice.registry.ts`. Throws nothing but `VoiceError`.
import type { VoiceAuth } from '../voice.auth';
import type { EstimatedCostPerMinuteUsd, VoiceProviderCommon } from '../voice.provider';

/** An E.164 number: `+` and 8 to 15 digits, the first not 0. */
export const E164_PATTERN = /^\+[1-9]\d{7,14}$/;

/**
 * How the engine reaches the phone network for one call. DATA ONLY: no secret, no function. The secret travels separately, as the
 * `VoiceAuth` the caller resolved, straight to the engine.
 */
export interface TelephonyDialConfig {
  /** The SIP trunk's host (`sip.telnyx.com`), no scheme, no user part. */
  trunkAddress: string;
  /** The stored name of the credential the engine authenticates the trunk with (`voice.telephony_telnyx`), or null. Never the secret. */
  loginRef: string | null;
  /** The number the call is placed from, E.164 (a number bought from the provider). */
  callerNumber: string;
  /** The provider's region or point of presence, when it has one (`us-east`). */
  region: string | null;
}

export interface TelephonyProvider extends VoiceProviderCommon {
  readonly credential: 'api_key' | 'sip_login';
  /** USD per minute of an outgoing United States call, an estimate. */
  readonly estimatedCostPerMinuteUsd: EstimatedCostPerMinuteUsd;
  /** The dial configuration for one call, from its own settings and `auth`. Throws `VoiceError` (`NOT_CONFIGURED` without a key). */
  dialConfig(auth: VoiceAuth): Promise<TelephonyDialConfig>;
}
