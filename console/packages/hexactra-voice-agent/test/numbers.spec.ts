// United States numbers (E64.5): the normalisation the gate decides with, and the extractor the host computes the given numbers with (E64.10).
import { E164_US, extractGivenNumbers, normalizeUsNumber, toE164, maskNumber } from '../src/numbers';

describe('normalizeUsNumber', () => {
  it('accepts the usual ways a United States number is written', () => {
    for (const raw of ['(555) 010-0199', '555-010-0199', '555.010.0199', '555 010 0199', '5550100199', '1-555-010-0199', '1 (555) 010-0199', '+1 555 010 0199', '+1 (555) 010-0199', '+15550100199', ' +15550100199 ']) {
      expect([raw, normalizeUsNumber(raw)]).toEqual([raw, { ok: true, e164: '+15550100199' }]);
    }
    expect(E164_US.test('+15550100199')).toBe(true);
    // Toll-free and United States territories are United States numbers.
    expect(toE164('1-800-555-0100')).toBe('+18005550100');
    expect(toE164('(787) 555-0100')).toBe('+17875550100');
  });

  it('refuses emergency and service numbers: 911, 988 and every N11, alone, after a 1, or as an area code', () => {
    for (const raw of ['911', '988', '411', '211', '611', '1-911', '+1 911', '+1988', '(911) 555-0100', '411-555-0100', '988']) {
      expect([raw, normalizeUsNumber(raw)]).toEqual([raw, { ok: false, problem: 'emergency' }]);
    }
  });

  it('refuses premium-rate numbers: 1-900, 1-976 and the 976 exchange', () => {
    for (const raw of ['1-900-555-0100', '(900) 555-0100', '+19005550100', '1-976-555-0100', '(212) 976-0100']) {
      expect([raw, normalizeUsNumber(raw)]).toEqual([raw, { ok: false, problem: 'premium' }]);
    }
  });

  it('refuses numbers of another country: another country code, the international prefix, a Canadian or Caribbean area code', () => {
    for (const raw of ['+44 20 7946 0958', '+52 55 1234 5678', '011 44 20 7946 0958', '(416) 555-0100', '+1 604 555 0100', '1-876-555-0100', '+18095550100']) {
      expect([raw, normalizeUsNumber(raw)]).toEqual([raw, { ok: false, problem: 'not_us' }]);
    }
  });

  it('refuses what is not a number', () => {
    for (const raw of ['', 'call me', '555-0199', '555-010-01999', '(055) 010-0199', '+1 155 010 0199', '+', '1+5550100199', 'tel:5550100199', '5550100199 ext 2', 12, null, undefined, 'x'.repeat(41)]) {
      expect([raw, normalizeUsNumber(raw)]).toEqual([raw, { ok: false, problem: 'not_a_number' }]);
    }
  });
});

describe('extractGivenNumbers', () => {
  it('finds every United States number the owner wrote, in E.164, once each, in the order first seen', () => {
    const texts = [
      'Call the pharmacy at (555) 010-0199 and ask about my refill. If closed, try 555.010.0200.',
      'Backup: +1 555 010 0201; the pharmacy again: 555-010-0199.',
      'Toll-free 1-800-555-0100.',
    ];
    expect(extractGivenNumbers(texts)).toEqual(['+15550100199', '+15550100200', '+15550100201', '+18005550100']);
  });

  it('leaves out numbers that are never dialled and digits that are not a phone number', () => {
    const texts = ['In an emergency call 911. Not 1-900-555-0100, not (416) 555-0100, not +44 20 7946 0958.', 'Order 123456789012, card 4111 1111 1111 1111, zip 94110, amount $5550.10.'];
    expect(extractGivenNumbers(texts)).toEqual([]);
  });

  it('ignores a number inside a longer run of digits and anything that is not text', () => {
    expect(extractGivenNumbers(['ref 155501001990', 'id 05550100199x'])).toEqual([]);
    expect(extractGivenNumbers([null as unknown as string, 'ok 5550100199'])).toEqual(['+15550100199']);
    expect(extractGivenNumbers([])).toEqual([]);
  });
});

describe('maskNumber (E64.24)', () => {
  it('keeps the last 4 digits only, as the call row does', () => {
    expect(maskNumber('+15550100199')).toBe('(•••) •••-0199');
    expect(maskNumber('+15550100199')).not.toMatch(/555/);
  });
});
