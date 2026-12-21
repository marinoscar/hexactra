// The sentence a failed call shows (#1595): one per closed code, the SIP status in words, never anything else.
import { callFailureText, CALL_FAILURES, isSipStatus } from './call-failure';
import { callEventProblem } from './voice.events';

describe('why a call failed', () => {
  it('has a sentence for every closed code, and none without one', () => {
    for (const f of CALL_FAILURES) expect(callFailureText(f)).toMatch(/\S/);
    expect(callFailureText(undefined)).toBeNull();
  });

  it('names the SIP status and what it usually means', () => {
    expect(callFailureText('sip_refused', 403)).toMatch(/^The phone network refused the call \(SIP 403\): the phone provider refused the call/);
    expect(callFailureText('sip_refused', 407)).toMatch(/SIP login/);
    expect(callFailureText('sip_refused', 499)).toBe('The phone network refused the call (SIP 499): the phone provider returned an error.');
    expect(callFailureText('voice_model')).toMatch(/voice model/);
  });

  it('accepts only a closed failure code and a SIP status on an ended event', () => {
    const at = new Date().toISOString();
    expect(callEventProblem({ type: 'ended', outcome: 'failed', at, error: 'CALL_FAILED', failure: 'sip_refused', sipStatus: 403 })).toBeNull();
    expect(callEventProblem({ type: 'ended', outcome: 'failed', at, failure: 'something the provider said' })).toBe('failure is not a closed code');
    expect(callEventProblem({ type: 'ended', outcome: 'failed', at, failure: 'sip_refused', sipStatus: 42 })).toBe('bad SIP status');
    expect(isSipStatus(603)).toBe(true);
  });
});
