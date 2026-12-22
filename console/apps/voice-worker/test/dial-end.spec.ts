// How a dial that was not answered is reported (#1608). A "not answered" status that comes back within seconds never rang a phone:
// the provider refused or could not route the call (an unauthenticated Telnyx trunk answers 480 in a second), so it is a refusal
// with its SIP status, which the owner reads on the step. A real ring that was not picked up stays `no_answer`.
import { SipCallError } from 'livekit-server-sdk';

import { dialEnd, dialEndDetail, NEVER_RANG_MS, trunkHeaders, watchCallee } from '../src/livekit/livekit-media';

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

describe('watchCallee (#1620)', () => {
  const watched = () => {
    jest.useFakeTimers();
    const log: unknown[] = [];
    return { log, w: watchCallee({ answered: () => log.push('answered'), close: (how, detail) => log.push(detail ? [how, detail] : how) }) };
  };
  afterEach(() => jest.useRealTimers());

  it('the other party leaving before the dial fails does not hide the refusal and its SIP status', () => {
    const { log, w } = watched();
    jest.advanceTimersByTime(2_000);
    w.left();
    expect(log).toEqual([]);
    jest.advanceTimersByTime(4_900); // late, but the leave is what is timed: 480 is still a refusal
    w.failed(sip(480));
    jest.advanceTimersByTime(60_000);
    expect(log).toEqual([['failed', { failure: 'sip_refused', sipStatus: 480 }]]);
  });

  it('without a dial result, a quick leave is a refusal and a late one is no answer', () => {
    const quick = watched();
    jest.advanceTimersByTime(2_000);
    quick.w.left();
    jest.advanceTimersByTime(5_000);
    expect(quick.log).toEqual([['failed', { failure: 'sip_refused' }]]);
    const late = watched();
    jest.advanceTimersByTime(NEVER_RANG_MS + 20_000);
    late.w.left();
    jest.advanceTimersByTime(5_000);
    expect(late.log).toEqual(['no_answer']);
  });

  it('answering and hanging up is a hang-up, whichever is seen first', () => {
    const a = watched();
    a.w.answered();
    a.w.left();
    expect(a.log).toEqual(['answered', 'remote_hangup']);
    const b = watched();
    b.w.left();
    b.w.answered();
    jest.advanceTimersByTime(60_000);
    expect(b.log).toEqual(['answered', 'remote_hangup']);
  });
});

describe('trunkHeaders (#1608)', () => {
  it('names the Telnyx SIP user name on the INVITE, only with a login, only for Telnyx', () => {
    expect(trunkHeaders({ provider: 'telnyx', auth: { kind: 'sip_login', username: 'hexactra-livekit' } })).toEqual({ 'X-Telnyx-Username': 'hexactra-livekit' });
    expect(trunkHeaders({ provider: 'telnyx', auth: { kind: 'none' } })).toBeUndefined();
    expect(trunkHeaders({ provider: 'other', auth: { kind: 'sip_login', username: 'u' } })).toBeUndefined();
  });
});
