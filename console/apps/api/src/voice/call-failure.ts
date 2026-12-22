// Why a call was not placed or was refused (#1595, epic E64): the worker's closed `failure` code and, for a refusal by the phone network,
// the SIP status. Turned into one sentence the owner reads on the call and the agent reads in the tool's result. Never a provider's text.
export const CALL_FAILURES = ['livekit_room', 'livekit_join', 'voice_model', 'sip_refused', 'not_configured'] as const;
export type CallFailure = (typeof CALL_FAILURES)[number];

const SET: ReadonlySet<string> = new Set(CALL_FAILURES);
export const isCallFailure = (v: unknown): v is CallFailure => typeof v === 'string' && SET.has(v);
export const isSipStatus = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 699;

/** What a SIP status means for an outgoing call, in words; the common ones only. */
const SIP: Readonly<Record<number, string>> = {
  401: 'the phone provider refused the SIP login (check the SIP user name and password on the Voice page match the Telnyx SIP connection\'s Outbound Calls Authentication)',
  403: 'the phone provider refused the call (a Telnyx trial account calls only its own verified number: upgrade it to call others; also check the SIP connection has an outbound voice profile that allows this country and owns the caller number)',
  404: 'the phone provider does not know the number or the SIP address',
  407: 'the phone provider refused the SIP login (check the SIP user name and password on the Voice page match the Telnyx SIP connection\'s Outbound Calls Authentication)',
  408: 'the phone provider did not put the call through in time (check the SIP user name and password on the Voice page and the connection\'s outbound voice profile)',
  480: 'the phone provider did not put the call through (check the SIP user name and password on the Voice page, the connection\'s outbound voice profile and that the caller number is on that connection)',
  484: 'the number is incomplete',
  488: 'the phone provider refused the call\'s audio format',
  500: 'the phone provider had an error',
  503: 'the phone provider is unavailable or out of capacity',
  603: 'the call was declined',
};

/** The sentence for a failed call, or null when the worker gave no failure. */
export function callFailureText(failure: CallFailure | undefined, sipStatus?: number): string | null {
  switch (failure) {
    case 'livekit_room':
      return 'Not placed: LiveKit refused to create the call (check the LiveKit URL, API key and secret on the Voice page).';
    case 'livekit_join':
      return 'Not placed: the voice worker could not join LiveKit (check the LiveKit URL, and that the server can reach LiveKit).';
    case 'voice_model':
      return 'Not placed: the voice model session did not start (check the OpenAI key and the voice model on the Voice page).';
    case 'not_configured':
      return 'Not placed: no LiveKit project is set on the Voice page.';
    case 'sip_refused': {
      const why = sipStatus !== undefined ? SIP[sipStatus] : undefined;
      return `The phone network refused the call${sipStatus !== undefined ? ` (SIP ${sipStatus})` : ''}: ${why ?? (sipStatus !== undefined ? 'the phone provider returned an error' : 'it ended before the phone could ring. If other numbers work, the phone provider\'s account may not allow this one (a Telnyx trial account calls only its own verified number)')}.`;
    }
    default:
      return null;
  }
}
