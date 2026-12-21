// How a dial that was not answered is reported (#1608). A "not answered" status that comes back within seconds never rang a phone:
// the provider refused or could not route the call (an unauthenticated Telnyx trunk answers 480 in a second), so it is a refusal
// with its SIP status, which the owner reads on the step. A real ring that was not picked up stays `no_answer`.
import { SipCallError } from 'livekit-server-sdk';

import { dialEnd, dialEndDetail, NEVER_RANG_MS, trunkHeaders } from '../src/livekit/livekit-media';

const sip = (code: number) => new SipCallError('sip_call_failed', `sip ${code}`, 400, 'failed_precondition', { sip_status_code: String(code) });

describe('dialEnd (#1608)', () => {
  it('a quick 480 or 408 is a refusal with its SIP status', () => {
    for (const code of [480, 408]) {
      const how = dialEnd(sip(code), 1200);
      expect(how).toBe('failed');
      expect(dialEndDetail(how, sip(code))).toEqual({ failure: 'sip_refused', sipStatus: code });
    }
  });

  it('a 480 after real ringing is no_answer, with nothing for the console', () => {
    const how = dialEnd(sip(480), NEVER_RANG_MS + 20_000);
    expect(how).toBe('no_answer');
    expect(dialEndDetail(how, sip(480))).toBeUndefined();
    expect(dialEnd(sip(487), 500)).toBe('no_answer'); // our own cancel
  });

  it('busy, other refusals and a non-SIP error keep their meaning', () => {
    expect(dialEnd(sip(486), 500)).toBe('busy');
    expect(dialEnd(sip(403), 500)).toBe('failed');
    expect(dialEndDetail('failed', sip(403))).toEqual({ failure: 'sip_refused', sipStatus: 403 });
    expect(dialEnd(new Error('x'), 500)).toBe('lost');
  });
});

describe('trunkHeaders (#1608)', () => {
  it('names the Telnyx SIP user name on the INVITE, only with a login, only for Telnyx', () => {
    expect(trunkHeaders({ provider: 'telnyx', auth: { kind: 'sip_login', username: 'hexactra-livekit' } })).toEqual({ 'X-Telnyx-Username': 'hexactra-livekit' });
    expect(trunkHeaders({ provider: 'telnyx', auth: { kind: 'none' } })).toBeUndefined();
    expect(trunkHeaders({ provider: 'other', auth: { kind: 'sip_login', username: 'u' } })).toBeUndefined();
  });
});
