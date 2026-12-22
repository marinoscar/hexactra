// The phone number gate (E64.5, hard rule 4): only a number the owner gave is dialled; emergency, premium-rate and non-US numbers never are; a
// non-empty allowed list binds; a number with an unknown outcome is not redialled. Through `executeTool` and the gate, as a host runs it.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';
import { checkPhoneNumber, NUMBER_REFUSED, numberRefusalText, PHONE_NUMBER_GATE, phoneNumberGate } from '../src/gates/phone-number';
import type { ContactNumberVerdict, VoiceExt } from '../src/context';
import { fakeVoiceRun } from '../src/testing';
import { phoneCall } from '../src/tools/phone-call';

type Run = ReturnType<typeof fakeVoiceRun>;
const call = (run: Run, args: Record<string, unknown>) => executeTool(run.ctx, phoneCall as never, { goal: 'Ask whether my prescription is ready.', facts: null, language: null, ...args }, new GatePipeline(run.gates as never) as never);
const steps = (run: Run) => [...run.store.steps.values()];

describe('checkPhoneNumber', () => {
  const voice = { givenNumbers: new Set(['+15550100199', '(555) 010-0200']), allowedNumbers: [] as string[] };

  it('accepts a given number in any usual format', () => {
    for (const raw of ['(555) 010-0199', '555-010-0199', '+15550100199', '1 555 010 0199']) expect([raw, checkPhoneNumber(voice, raw)]).toEqual([raw, { ok: true, e164: '+15550100199' }]);
    // The host's set may hold a number as written: the gate normalises it.
    expect(checkPhoneNumber(voice, '+15550100200')).toEqual({ ok: true, e164: '+15550100200' });
  });

  it('refuses a number the owner did not give', () => {
    expect(checkPhoneNumber(voice, '(555) 010-0300')).toMatchObject({ ok: false, code: NUMBER_REFUSED, reason: 'not_given' });
  });

  it('refuses non-US, emergency and premium-rate numbers, even when given', () => {
    const all = { givenNumbers: new Set(['+442079460958', '911', '+19005550100', '+14165550100', '988']), allowedNumbers: [] };
    expect(checkPhoneNumber(all, '+44 20 7946 0958')).toMatchObject({ ok: false, reason: 'not_us' });
    expect(checkPhoneNumber(all, '(416) 555-0100')).toMatchObject({ ok: false, reason: 'not_us' });
    expect(checkPhoneNumber(all, '911')).toMatchObject({ ok: false, reason: 'emergency' });
    expect(checkPhoneNumber(all, '988')).toMatchObject({ ok: false, reason: 'emergency' });
    expect(checkPhoneNumber(all, '1-900-555-0100')).toMatchObject({ ok: false, reason: 'premium' });
    expect(checkPhoneNumber(all, '1-976-555-0100')).toMatchObject({ ok: false, reason: 'premium' });
  });

  it('binds a non-empty allowed list; an empty one allows any given number', () => {
    const listed = { givenNumbers: new Set(['+15550100199', '+15550100200']), allowedNumbers: ['555-010-0200'] };
    expect(checkPhoneNumber(listed, '555-010-0199')).toEqual({ ok: false, code: NUMBER_REFUSED, reason: 'not_allowed', text: numberRefusalText('not_allowed', ['+15550100200']) });
    expect(checkPhoneNumber(listed, '555-010-0200')).toEqual({ ok: true, e164: '+15550100200' });
    // A number in the allowed list that the owner did not give is still refused.
    expect(checkPhoneNumber({ givenNumbers: new Set<string>(), allowedNumbers: ['555-010-0200'] }, '555-010-0200')).toMatchObject({ ok: false, reason: 'not_given' });
  });

  it('refuses a number whose earlier call in this run has an unknown outcome', () => {
    const memory = { unknownSteps: [{ seq: 3, what: 'call (•••) •••-0199', category: 'phone_call', label: 'phone_call', host: '(•••) •••-0199' }] };
    expect(checkPhoneNumber(voice, '555-010-0199', memory)).toMatchObject({ ok: false, reason: 'unknown_outcome' });
    expect(checkPhoneNumber(voice, '555-010-0200', memory)).toEqual({ ok: true, e164: '+15550100200' });
  });

  it('has a refusal the model can read for every reason, with the code', () => {
    for (const reason of ['not_a_number', 'not_us', 'emergency', 'premium', 'not_given', 'contact_choice', 'contact_not_named', 'not_allowed', 'unknown_outcome'] as const) {
      expect(numberRefusalText(reason)).toMatch(/^Refused \(NUMBER_REFUSED\): /);
    }
    expect(numberRefusalText('not_given')).toContain('a number from a page, an email, a file or a call is never dialled');
  });
});

describe('the phone_number gate through executeTool', () => {
  it('is the gate phone_call names', () => {
    expect(phoneNumberGate.name).toBe(PHONE_NUMBER_GATE);
    expect(Object.keys(phoneCall.gated ?? {})).toEqual([PHONE_NUMBER_GATE]);
  });

  it('refuses before anything is dialled and records a failed step with the code', async () => {
    for (const [to, reason] of [
      ['(555) 010-0300', 'not_given'],
      ['+44 20 7946 0958', 'not_us'],
      ['911', 'emergency'],
      ['1-900-555-0100', 'premium'],
    ] as const) {
      const run = fakeVoiceRun({ givenNumbers: ['+15550100199', '911', '+19005550100', '+442079460958'] });
      const text = await call(run, { to });
      expect([to, text]).toEqual([to, numberRefusalText(reason)]);
      expect(run.port.calls).toEqual([]);
      const rows = steps(run);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: 'phone_call', ok: false, summary: `refused by policy (NUMBER_REFUSED): ${reason}` });
    }
  });

  it("asks the host about a number the owner did not write: a contact they named is dialled, anything else is refused (E64.40)", async () => {
    const asked: string[] = [];
    const run = (kind: ContactNumberVerdict, over: Partial<VoiceExt> = {}) => {
      const r = fakeVoiceRun();
      Object.assign(r.ctx.ext.voice!, { contactNumber: async (n: string) => (asked.push(n), kind), ...over });
      return r;
    };
    const named = run({ kind: 'named' });
    await call(named, { to: '(555) 010-0300' });
    expect(named.port.calls.map((b) => b.to)).toEqual(['+15550100300']);

    const choices = ['Ana Ruiz, mobile, ending 0300', 'Ana Gil, mobile, ending 0301'];
    for (const [verdict, reason, list] of [
      [{ kind: 'ask', choices }, 'contact_choice', choices],
      [{ kind: 'unnamed' }, 'contact_not_named', []],
      [{ kind: 'none' }, 'not_given', []],
    ] as [ContactNumberVerdict, 'contact_choice' | 'contact_not_named' | 'not_given', string[]][]) {
      const r = run(verdict);
      expect(await call(r, { to: '(555) 010-0300' })).toBe(numberRefusalText(reason, list));
      expect(r.port.calls).toEqual([]);
      // The step holds the reason and the masked number: no name and no other contact.
      expect(JSON.stringify(steps(r))).not.toMatch(/Ana|0100300/);
    }
    expect(asked).toEqual(Array(4).fill('+15550100300'));

    // The task's allowed numbers still bind, and what is never dialled is never looked up.
    const listed = run({ kind: 'named' }, { allowedNumbers: ['+15550100199'] });
    expect(await call(listed, { to: '(555) 010-0300' })).toBe(numberRefusalText('not_allowed', ['+15550100199']));
    for (const to of ['911', '1-900-555-0100', '+44 20 7946 0958', '(555) 010-0199']) await call(run({ kind: 'named' }), { to });
    expect(asked).toHaveLength(5);
  });

  it('refuses a number outside a non-empty allowed list', async () => {
    const run = fakeVoiceRun({ givenNumbers: ['+15550100199', '+15550100200'], allowedNumbers: ['+15550100200'] });
    expect(await call(run, { to: '555-010-0199' })).toBe(numberRefusalText('not_allowed', ['+15550100200']));
    expect(run.port.calls).toEqual([]);
  });

  it('lets a given number through in each format, normalised for the brief', async () => {
    for (const to of ['(555) 010-0199', '555-010-0199', '+15550100199']) {
      const run = fakeVoiceRun();
      await call(run, { to });
      expect(run.port.calls.map((b) => b.to)).toEqual(['+15550100199']);
    }
  });
});
