// E64.16 (#1519): the `call_number` task parameter (`@app/shared/task-params`, dependency-free because the web form reads it) and the phone
// number gate (`@marinoscar/hexactra-voice-agent/numbers`) answer every number the same way. The shared file holds a copy of the gate's rule;
// this spec is what keeps the copy honest: the same lists, and the same answer for every area code and every way of writing a number.
import { NON_US_AREA_CODES as GATE_NON_US, PREMIUM_AREA_CODES as GATE_PREMIUM, extractGivenNumbers, normalizeUsNumber } from '@marinoscar/hexactra-voice-agent/numbers';
import { checkPhoneNumber } from '@marinoscar/hexactra-voice-agent/gates';
import { NON_US_AREA_CODES, PREMIUM_AREA_CODES, normalizeUsPhone, normalizeValue, definitionProblems, render } from '@app/shared/task-params';

describe('the call_number rule is the gate rule', () => {
  it('has the same area code lists', () => {
    expect([...NON_US_AREA_CODES].sort()).toEqual([...GATE_NON_US].sort());
    expect([...PREMIUM_AREA_CODES].sort()).toEqual([...GATE_PREMIUM].sort());
  });

  it('answers every area code, written every usual way, as the gate does', () => {
    const forms = (area: string, ex: string, line: string) => [
      `${area}${ex}${line}`,
      `(${area}) ${ex}-${line}`,
      `${area}-${ex}-${line}`,
      `${area}.${ex}.${line}`,
      `1${area}${ex}${line}`,
      `1-${area}-${ex}-${line}`,
      `+1 ${area} ${ex} ${line}`,
      `+1${area}${ex}${line}`,
    ];
    let compared = 0;
    for (let a = 100; a <= 999; a += 1) {
      for (const ex of ['555', '976', '010', '211']) {
        for (const raw of forms(String(a), ex, '0199')) {
          expect([raw, normalizeUsPhone(raw)]).toEqual([raw, normalizeUsNumber(raw)]);
          compared += 1;
        }
      }
    }
    expect(compared).toBe(900 * 4 * 8);
  });

  it('answers the odd cases as the gate does', () => {
    const odd = ['', '   ', '911', '1-911', '+1 988', '411', '988', '+44 20 7946 0958', '011 44 20 7946 0958', '+1+5550100199', 'call 555 010 0199', '555-0199', '12345', '+1 (555) 010-0199 ext 2', ' (555) 010-0199 ', '5'.repeat(41)];
    for (const raw of odd) expect([raw, normalizeUsPhone(raw)]).toEqual([raw, normalizeUsNumber(raw)]);
    for (const raw of [null, undefined, 5550100199, {}]) expect(normalizeUsPhone(raw)).toEqual(normalizeUsNumber(raw));
  });
});

describe('a call_number parameter', () => {
  const def = { key: 'number', label: 'Number', type: 'call_number' as const, required: true };

  it('stores a United States number in E.164 and refuses what is never called, in words', () => {
    expect(normalizeValue(def, '(555) 010-0199')).toEqual({ value: '+15550100199' });
    expect(normalizeValue(def, '911').error).toMatch(/Emergency and service numbers/);
    expect(normalizeValue(def, '1-900-555-0199').error).toMatch(/Premium-rate/);
    expect(normalizeValue(def, '+44 20 7946 0958').error).toBe('Only United States numbers can be called');
    expect(normalizeValue(def, '(416) 555-0199').error).toBe('Only United States numbers can be called');
    expect(normalizeValue(def, 'tomorrow').error).toMatch(/Enter a United States phone number/);
  });

  it('is never sensitive, never a saved detail and has no limits', () => {
    expect(definitionProblems({ ...def, sensitive: true }).map((p) => p.message)).toContain('A number to call cannot be sensitive: the agent reads the number to call it');
    expect(definitionProblems({ ...def, default: { identity: { field: 'phone' } } }).map((p) => p.message)).toContain('A number to call cannot come from your saved details: the agent reads the number to call it');
    expect(definitionProblems({ ...def, constraints: { pattern: '\\d+' } }).map((p) => p.message)).toContain('A number to call has no limits: it is a United States number');
    expect(definitionProblems({ ...def, default: { value: '911' } }).map((p) => p.message)).toEqual([expect.stringMatching(/^The default: Emergency/)]);
    expect(definitionProblems({ ...def, default: { value: '555 010 0199' } })).toEqual([]);
  });

  it('leaves `phone` as it was: any number of any country', () => {
    expect(normalizeValue({ type: 'phone' }, '+506 2222 3333')).toEqual({ value: '+506 2222 3333' });
    expect(normalizeValue({ type: 'phone' }, '555-0199')).toEqual({ value: '555-0199' });
  });

  it('gives a number the gate accepts as one the owner gave; a number from an email is still refused', () => {
    const value = normalizeValue(def, '(555) 010-0199').value!;
    // What the run's goal holds once the value is filled in (the runner marks values ⟦ ⟧).
    const goal = render('Call {{Number}} and ask when the order ships', { number: value }, { mark: true });
    const given = new Set(extractGivenNumbers([goal]));
    expect(checkPhoneNumber({ givenNumbers: given, allowedNumbers: [] }, value)).toEqual({ ok: true, e164: '+15550100199' });
    // A number the agent read in an email is not in the owner's text: refused.
    const fromEmail = '(555) 010-0142';
    expect(checkPhoneNumber({ givenNumbers: given, allowedNumbers: [] }, fromEmail)).toMatchObject({ ok: false, reason: 'not_given' });
    // A task's allowed numbers narrow it further.
    expect(checkPhoneNumber({ givenNumbers: given, allowedNumbers: ['+15550100100'] }, value)).toMatchObject({ ok: false, reason: 'not_allowed' });
  });
});
