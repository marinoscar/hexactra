// E64.6 (#1509): the pure parts of a run's call data. The number is kept only as its last 4 digits and an HMAC; call text is masked with
// the shared sensitive patterns plus spoken codes before any write.
import { maskNumber } from '@marinoscar/hexactra-voice-agent';

import { callNumberHash, isE164, maskCallNumber } from '../src/voice/calls/call-number';
import { maskAndClip, maskCallText } from '../src/voice/calls/call-transcript-mask';
import { maskReported } from '../src/voice/calls/calls.service';

const SECRET = 'unit-test-secret-not-real-0000000000';

describe('the call number (#1509)', () => {
  it('accepts E.164 only', () => {
    expect(isE164('+15555550199')).toBe(true);
    expect(isE164('+525512345678')).toBe(true);
    expect(isE164('5555550199')).toBe(false);
    expect(isE164('+0555550199')).toBe(false);
    expect(isE164('+1 555 555 0199')).toBe(false);
    expect(isE164('+1234567890123456')).toBe(false);
  });

  it('masks all but the last 4 digits', () => {
    const masked = maskCallNumber('+15555550199');
    expect(masked).toBe('(•••) •••-0199');
    expect(masked.replace(/\D/g, '')).toBe('0199');
    expect(() => maskCallNumber('555-0199')).toThrow(RangeError);
  });

  it("is the same text as the voice package's step mask (E64.24): a step and the call row show a number alike", () => {
    for (const n of ['+15555550199', '+12125550100', '+19875550001', '+525512345678']) expect(maskNumber(n)).toBe(maskCallNumber(n));
  });

  it('hashes with a server key: stable, keyed, and never the number', () => {
    const a = callNumberHash('+15555550199', SECRET);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(callNumberHash('+15555550199', SECRET)).toBe(a);
    expect(callNumberHash('+15555550198', SECRET)).not.toBe(a);
    expect(callNumberHash('+15555550199', `${SECRET}-other`)).not.toBe(a);
    expect(a).not.toContain('5555550199');
    expect(() => callNumberHash('+15555550199', '')).toThrow(/JWT_SECRET/);
  });
});

describe('call transcript masking (#1509)', () => {
  it('masks a card number, a one-time code and an email in one turn', () => {
    const raw = 'Sure, the card is 4242 4242 4242 4242, my code is 482913 and my email is owner.person@example.com.';
    const r = maskCallText(raw);
    expect(r.text).not.toContain('4242 4242 4242 4242');
    expect(r.text).not.toContain('482913');
    expect(r.text).not.toContain('owner.person@example.com');
    expect(r.text).toContain('code is ••••••');
    expect(r.count).toBe(3);
  });

  it('masks codes said digit by digit, and in Spanish', () => {
    expect(maskCallText('The verification code is 4 8 2 9 1 3.').text).toBe('The verification code is • • • • • •.');
    expect(maskCallText('Su código es 7731.').text).toBe('Su código es ••••.');
    expect(maskCallText('My PIN: 0420').text).toBe('My PIN: ••••');
  });

  it('leaves ordinary numbers alone and is idempotent', () => {
    const plain = 'I will call back in 15 minutes about order 42.';
    expect(maskCallText(plain)).toEqual({ text: plain, count: 0 });
    const once = maskCallText('code 123456, card 4111111111111111').text;
    expect(maskCallText(once)).toEqual({ text: once, count: 0 });
  });

  it('clips after masking', () => {
    const r = maskAndClip(`${'a'.repeat(1990)} 4242424242424242`, 2000);
    expect(r.text.length).toBe(2000);
    expect(r.text).not.toMatch(/\d{5,}/);
  });

  it('masks reported keys and values, strings only, at most 20', () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, 'v']));
    expect(Object.keys(maskReported(many))).toHaveLength(20);
    expect(maskReported({ confirmation: 'sent to someone@example.com', bad: 7 as never })).toEqual({ confirmation: expect.not.stringContaining('someone@example.com') });
  });
});
