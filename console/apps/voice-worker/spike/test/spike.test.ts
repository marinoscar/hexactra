// SPIKE (E64.3, #1506): the parts that need no network. `node --test test/` (Node 24 strips the types; no install needed).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  checkAllowed,
  dtmfCodes,
  maskNumber,
  parseAllowlist,
  parseArgs,
  parseUsNumber,
  requireEnv,
  REQUIRED_ENV,
  SpikeRefusal,
} from '../src/brief.ts';
import { outcomeOf, type SpikeEvent } from '../src/events.ts';
import { planFor, summarizeDtmf, summarizeMenu, summarizeStop } from '../src/measure.ts';
import { formatCall } from '../src/report.ts';
import { estimateCost, pricesFromEnv, stopLatency, summarize, talkSeconds, turnDelays } from '../src/stats.ts';

// 555-01xx numbers are reserved for fiction: never a real person.
const OWN = '+12025550142';
const OTHER = '+12025550199';

const refusal = (code: SpikeRefusal['code']) => (err: unknown) => err instanceof SpikeRefusal && err.code === code;

describe('number allowlist', () => {
  it('refuses a number that is not on SPIKE_ALLOWED_NUMBERS', () => {
    const allow = parseAllowlist(`${OWN}`);
    assert.throws(() => checkAllowed(OTHER, allow), refusal('NUMBER_NOT_ALLOWED'));
  });

  it('allows a listed number, written with separators', () => {
    assert.equal(checkAllowed('+1 (202) 555-0142', parseAllowlist(` ${OWN} , `)), OWN);
  });

  it('allows nothing when the list is empty or unset', () => {
    assert.throws(() => checkAllowed(OWN, parseAllowlist('')), refusal('NUMBER_NOT_ALLOWED'));
    assert.throws(() => checkAllowed(OWN, parseAllowlist(undefined)), refusal('NUMBER_NOT_ALLOWED'));
  });

  it('refuses non-US, emergency, short and premium-rate numbers, even when listed', () => {
    for (const n of ['+442071234567', '911', '+1911', '988', '+19005550100', '+19765550100', '+12115550100', '2025550142']) {
      assert.throws(() => parseUsNumber(n), refusal('NUMBER_INVALID'), n);
    }
    assert.throws(() => parseAllowlist('+19005550100'), refusal('NUMBER_INVALID'));
  });

  it('never prints the full number in a refusal', () => {
    try {
      checkAllowed(OTHER, parseAllowlist(OWN));
      assert.fail('expected a refusal');
    } catch (err) {
      assert.ok(err instanceof SpikeRefusal);
      assert.ok(!err.message.includes('5550199'));
      assert.ok(err.message.includes(maskNumber(OTHER)));
    }
  });
});

describe('environment', () => {
  it('refuses to run without every key, naming the missing ones and no value', () => {
    const env = { TELNYX_API_KEY: 'k-secret', LIVEKIT_URL: 'wss://x' };
    assert.throws(
      () => requireEnv(env),
      (err: unknown) => err instanceof SpikeRefusal && err.code === 'ENV_MISSING' && err.message.includes('OPENAI_API_KEY') && !err.message.includes('k-secret'),
    );
  });

  it('accepts a full environment', () => {
    const env = Object.fromEntries(REQUIRED_ENV.map((k) => [k, k === 'SPIKE_ALLOWED_NUMBERS' ? OWN : 'v']));
    assert.equal(requireEnv(env).SPIKE_ALLOWED_NUMBERS, OWN);
  });
});

describe('arguments', () => {
  it('parses --to --language --goal', () => {
    const a = parseArgs(['--to', OWN, '--language', 'es', '--goal', 'Pregunta el horario']);
    assert.deepEqual(a.brief, { to: OWN, language: 'es', goal: 'Pregunta el horario', maxMinutes: 5 });
    assert.equal(a.measure, null);
  });

  it('refuses another language, an unknown flag and a missing goal', () => {
    assert.throws(() => parseArgs(['--to', OWN, '--language', 'fr', '--goal', 'x']), refusal('ARGS_INVALID'));
    assert.throws(() => parseArgs(['--to', OWN, '--goal', 'x', '--retry', '3']), refusal('ARGS_INVALID'));
    assert.throws(() => parseArgs(['--to', OWN]), refusal('ARGS_INVALID'));
  });

  it('gives each measurement a default goal and plan', () => {
    const a = parseArgs(['--to', OWN, '--measure', 'dtmf']);
    assert.ok(a.brief.goal.includes('send_dtmf'));
    assert.equal(planFor('dtmf', a.count, a.stopAfterS).calls, 20);
    assert.equal(planFor('spam', null, 8).calls, 5);
    assert.equal(planFor('stop', 3, 4).stopAfterS, 4);
    assert.equal(planFor('menu', null, 8).question, 3);
  });
});

describe('keypad digits', () => {
  it('maps * and # to LiveKit codes 10 and 11', () => {
    assert.deepEqual(dtmfCodes('1*#'), [
      { code: 1, digit: '1' },
      { code: 10, digit: '*' },
      { code: 11, digit: '#' },
    ]);
  });
  it('refuses anything else and more than 32 digits', () => {
    assert.throws(() => dtmfCodes('1a'), refusal('ARGS_INVALID'));
    assert.throws(() => dtmfCodes('1'.repeat(33)), refusal('ARGS_INVALID'));
  });
});

describe('timing statistics', () => {
  it('median, worst and p90', () => {
    assert.deepEqual(summarize([400, 100, 300, 200]), { count: 4, medianMs: 250, worstMs: 400, p90Ms: 400 });
    assert.deepEqual(summarize([5, 1, 3]), { count: 3, medianMs: 3, worstMs: 5, p90Ms: 5 });
    assert.deepEqual(summarize([]), { count: 0, medianMs: null, worstMs: null, p90Ms: null });
  });

  it('a turn runs from the last stop of the other party to the agent starting; the greeting is not a turn', () => {
    const ev: SpikeEvent[] = [
      { t: 0, type: 'answered' },
      { t: 100, type: 'agent_started' }, // greeting
      { t: 2000, type: 'other_stopped' },
      { t: 2600, type: 'agent_started' }, // 600
      { t: 5000, type: 'other_stopped' },
      { t: 5500, type: 'other_stopped' }, // they went on
      { t: 6400, type: 'agent_started' }, // 900
    ];
    assert.deepEqual(turnDelays(ev), [600, 900]);
  });

  it('stop latency runs from the signal to the phone leg leaving', () => {
    const ev: SpikeEvent[] = [
      { t: 0, type: 'answered' },
      { t: 8000, type: 'stop_signal' },
      { t: 8420, type: 'leg_gone' },
    ];
    assert.equal(stopLatency(ev), 420);
    assert.equal(stopLatency(ev.slice(0, 1)), null);
    assert.equal(talkSeconds(ev), 8.42);
    assert.equal(outcomeOf(ev), 'stopped');
    assert.deepEqual(summarizeStop([{ events: ev, outcome: 'stopped' }, { events: [], outcome: 'unknown' }]).medianMs, 420);
  });
});

describe('outcomes and measurements', () => {
  it('a call with no hang-up is unknown, never completed', () => {
    assert.equal(outcomeOf([{ t: 0, type: 'dialing' }, { t: 1, type: 'answered' }]), 'unknown');
    assert.equal(outcomeOf([{ t: 0, type: 'answered' }, { t: 9, type: 'hangup', by: 'agent' }]), 'completed');
    assert.equal(outcomeOf([{ t: 0, type: 'failed', code: '486' }]), 'busy');
    assert.equal(outcomeOf([{ t: 0, type: 'failed', code: '480' }]), 'no_answer');
  });

  it('counts DTMF misses over answered calls only', () => {
    const hit = { events: [{ t: 0, type: 'answered' }, { t: 1, type: 'tool', name: 'send_dtmf', args: { digits: '1' } }] as SpikeEvent[], outcome: 'completed' as const };
    const miss = { events: [{ t: 0, type: 'answered' }] as SpikeEvent[], outcome: 'completed' as const };
    const unanswered = { events: [{ t: 0, type: 'failed', code: '480' }] as SpikeEvent[], outcome: 'no_answer' as const };
    assert.deepEqual(summarizeDtmf([hit, miss, unanswered]), { answered: 2, misses: 1, withDtmf: 1 });
  });

  it('a menu call: two choices, then speech on hold is counted', () => {
    const ev: SpikeEvent[] = [
      { t: 0, type: 'answered' },
      { t: 5, type: 'tool', name: 'send_dtmf', args: { digits: '1' } },
      { t: 9, type: 'tool', name: 'send_dtmf', args: { digits: '2' } },
      { t: 200, type: 'turn', speaker: 'agent', text: 'Hello?' },
    ];
    assert.deepEqual(summarizeMenu({ events: ev, outcome: 'completed' }), { dtmfSent: 2, agentTurnsAfterLastDtmf: 1, outcome: 'completed' });
  });
});

describe('cost estimate', () => {
  it('is unknown unless every price is given; never a built-in price', () => {
    assert.equal(estimateCost(120, pricesFromEnv({})).totalUsd, null);
    const p = pricesFromEnv({ SPIKE_PRICE_TELNYX_PER_MIN: '0.01', SPIKE_PRICE_LIVEKIT_PER_MIN: '0.01', SPIKE_PRICE_VOICE_PER_MIN: '0.05' });
    // 90 s: telephony rounds up to 2 minutes, the others are per second.
    assert.deepEqual(estimateCost(90, p), { minutes: 1.5, totalUsd: 0.11, parts: { telnyxPerMinute: 0.02, livekitPerMinute: 0.015, voiceModelPerMinute: 0.075 } });
  });

  it('the printed report masks the number', () => {
    const out = formatCall(
      { to: OWN, language: 'en', goal: 'x', maxMinutes: 5 },
      { events: [{ t: 0, type: 'dialing' }, { t: 3000, type: 'answered' }, { t: 9000, type: 'hangup', by: 'agent' }], outcome: 'completed' },
      pricesFromEnv({}),
    );
    assert.ok(!out.includes('5550142'));
    assert.ok(out.includes('-0142'));
    assert.ok(out.includes('dial to answer: 3000 ms'));
  });
});
