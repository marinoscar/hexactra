// The console prices a call (E64.25, #1581), without a database: the pricing rule (`call-pricing.ts`) and the running cost of one call
// (`runner/host/voice-cost.ts`) that adds to the call, the run and the job's budget.
import { BudgetTracker, computeEffectiveBudget } from '@marinoscar/hexactra-agent';

import { CallCost } from '../src/runner/host/voice-cost';
import { callPricesOf, priceCallSeconds, type CallPrices } from '../src/voice/calls/call-pricing';

const ALL: CallPrices = { telephony: 0.01, voice_model: 0.05, engine: 0.04 };

describe('priceCallSeconds', () => {
  it.each([
    { seconds: 60, prices: ALL, usd: 0.1, known: true },
    { seconds: 90, prices: ALL, usd: 0.15, known: true },
    { seconds: 0, prices: ALL, usd: 0, known: true },
    { seconds: 0, prices: { telephony: null, voice_model: null, engine: null }, usd: 0, known: true },
    { seconds: 60, prices: { telephony: null, voice_model: null, engine: null }, usd: 0, known: false },
    { seconds: 60, prices: { ...ALL, engine: null }, usd: 0.06, known: false },
    { seconds: 60, prices: { ...ALL, engine: 0 }, usd: 0.06, known: true },
    { seconds: 60, prices: { ...ALL, telephony: -1 }, usd: 0.09, known: false },
    { seconds: Number.NaN, prices: ALL, usd: 0, known: true },
  ])('$seconds s at $prices: $usd, known $known', ({ seconds, prices, usd, known }) => {
    const p = priceCallSeconds(seconds, prices);
    expect(p.usd).toBeCloseTo(usd, 6);
    expect(p.known).toBe(known);
  });
});

describe('callPricesOf', () => {
  it('reads each provider\'s price; one that throws or is not a price is none', async () => {
    const ids = { telephony: 't', voice_model: 'm', engine: 'e' };
    const prices = await callPricesOf(async (kind) => {
      if (kind === 'engine') throw new Error('settings down');
      return kind === 'telephony' ? 0.007 : Number.NaN;
    }, ids);
    expect(prices).toEqual({ telephony: 0.007, voice_model: null, engine: null });
  });
});

function harness(prices: CallPrices, maxCostUsd: number | null = null) {
  const budget = { maxActions: null, maxModelCalls: null, maxActiveMinutes: null, maxInputTokens: null, maxOutputTokens: null, maxCostUsd } as never;
  const tracker = new BudgetTracker(computeEffectiveBudget(budget, null as never, 'hard'));
  const writes: { usd: number; known: boolean }[] = [];
  const cost = new CallCost(prices, tracker, async (usd, known) => void writes.push({ usd, known }));
  return { tracker, writes, cost };
}

describe('CallCost', () => {
  it('usage with no price: priced by the console, only the rise is added, the budget sees it', async () => {
    const { tracker, writes, cost } = harness(ALL, 0.1);
    expect(await cost.report(null, 30)).toBe(true);
    expect(tracker.state().exhausted).toBeNull();
    expect(await cost.report(null, 90)).toBe(true);
    expect(writes).toEqual([{ usd: 0.05, known: true }, { usd: 0.1, known: true }]);
    expect(tracker.used().cost).toBeCloseTo(0.15, 6);
    expect(tracker.state().exhausted).toBe('cost');
    expect(tracker.costKnown).toBe(true);
    // After the end the call's own seconds settle it; no second count of what was already added.
    await cost.settle(90);
    expect(writes).toHaveLength(2);
    expect(cost.endInput()).toEqual({});
  });

  it('no price: the cost is flagged unknown once, never written as $0 known', async () => {
    const { tracker, writes, cost } = harness({ telephony: null, voice_model: null, engine: null });
    expect(await cost.report(null, 30)).toBe(false);
    expect(await cost.report(null, 60)).toBe(false);
    await cost.settle(70);
    expect(writes).toEqual([{ usd: 0, known: false }]);
    expect(tracker.costKnown).toBe(false);
  });

  it('a call that ends before any usage is reported is priced from its own seconds', async () => {
    const { writes, cost } = harness(ALL);
    await cost.settle(6);
    expect(writes).toEqual([{ usd: 0.01, known: true }]);
  });

  it('an unanswered call costs nothing and stays known', async () => {
    const { writes, tracker, cost } = harness({ telephony: null, voice_model: null, engine: null });
    await cost.settle(0);
    expect(writes).toEqual([]);
    expect(tracker.costKnown).toBe(true);
  });

  it('an engine that prices its own usage is taken at its word; the console does not add its own price', async () => {
    const { writes, cost } = harness(ALL);
    await cost.report(0.02, 30);
    await cost.report(0.05, 60);
    await cost.report(null, 120);
    await cost.settle(200);
    expect(writes).toEqual([{ usd: 0.02, known: true }, { usd: 0.03, known: true }]);
    expect(cost.endInput()).toEqual({ totalCostUsd: 0.05 });
  });
});
