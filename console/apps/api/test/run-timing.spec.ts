// Where a run's time went (E58.27, #1278): the pure split the run page, the export and the policy editor read.
import { busyWaitMs, modelTimes, runTiming, SLOW_MODEL_MS, tiersByModel } from '../src/tasks/run-timing';

const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 1, 0, s));
const step = (kind: string, action: string | null, durationMs: number, summary = 'done', createdAt: Date | null = null) => ({ kind, action, durationMs, summary, createdAt });

describe('runTiming', () => {
  it('splits a finished run into the model, the browser and tools, the site, the owner and the rest', () => {
    // As the Marriott keep-alive run (3355d2c2): 22 min, most of it the owner's sign-in cards.
    const t = runTiming(
      { startedAt: at(0), finishedAt: at(1331), activeMs: 236_000, activeSince: null, modelMs: 97_000, modelCalls: 45, models: ['openai:gpt-6-luna'] },
      [step('action', 'navigate', 6_000), step('action', 'click', 36_000), step('note', 'busy_wait', 0, 'Waited 2 s for the page to finish loading.', at(100)), step('action', 'wait_for', 15_000, 'timed out', at(200)), step('handoff', null, 300)],
      () => ['standard'],
      at(2000).getTime(),
    );
    expect(t.totalMs).toBe(1_331_000);
    expect(t.parts).toEqual({ modelMs: 97_000, toolsMs: 42_000, siteMs: 17_000, ownerMs: 1_095_000, otherMs: 80_000 });
    expect(t.slowest).toEqual({ model: 'openai:gpt-6-luna', tiers: ['standard'], calls: 45, avgMs: 2_156, slow: false });
  });

  it('counts two waits for the same page side by side once, and never more than the running time left', () => {
    const steps = [step('note', 'busy_wait', 0, 'The page is still loading after 180 s (spinner).', at(1000)), step('note', 'busy_wait', 0, 'The page is still loading after 180 s (spinner).', at(1001))];
    const t = runTiming({ startedAt: at(0), finishedAt: at(2000), activeMs: 1_500_000, activeSince: null, modelMs: 1_000_000, modelCalls: 60 }, steps, undefined, at(2000).getTime());
    expect(t.parts.siteMs).toBe(181_000);
    const tight = runTiming({ startedAt: at(0), finishedAt: at(2000), activeMs: 1_100_000, activeSince: null, modelMs: 1_000_000, modelCalls: 60 }, steps, undefined, at(2000).getTime());
    expect(tight.parts).toMatchObject({ siteMs: 100_000, otherMs: 0 });
  });

  it('names a model above 8 s per call slow, with the tiers it served', () => {
    const t = runTiming(
      { startedAt: at(0), finishedAt: at(100), activeMs: 100_000, activeSince: null, modelMs: 90_000, modelCalls: 5, modelTime: { 'openai:fast': { calls: 3, ms: 6_000 }, 'local:qwen': { calls: 2, ms: 84_000 } } },
      [],
      tiersByModel({ resolvedTiers: { fast: { model: 'openai:fast' }, standard: { model: 'local:qwen' }, frontier: { model: 'local:qwen' } } }),
      0,
    );
    expect(t.models.map((m) => m.model)).toEqual(['local:qwen', 'openai:fast']);
    expect(t.slowest).toEqual({ model: 'local:qwen', tiers: ['standard', 'frontier'], calls: 2, avgMs: 42_000, slow: true });
    expect(SLOW_MODEL_MS).toBe(8_000);
  });

  it('says the model time is not known for a run from before it was measured, and a run not started took no time', () => {
    expect(runTiming({ startedAt: at(0), finishedAt: at(10), activeMs: 10_000, activeSince: null, modelMs: 0, modelCalls: 3 }, [], undefined, 0).parts.modelMs).toBeNull();
    expect(runTiming({ startedAt: null, finishedAt: null, activeMs: 0, activeSince: null, modelMs: 0, modelCalls: 0 }, [], undefined, 0)).toEqual({ totalMs: 0, parts: { modelMs: 0, toolsMs: 0, siteMs: 0, ownerMs: 0, otherMs: 0 }, models: [], slowest: null });
  });

  it('counts a live run to now', () => {
    const t = runTiming({ startedAt: at(0), finishedAt: null, activeMs: 5_000, activeSince: at(50), modelMs: 4_000, modelCalls: 2 }, [], undefined, at(60).getTime());
    expect(t).toMatchObject({ totalMs: 60_000, parts: { ownerMs: 45_000, otherMs: 11_000 } });
  });
});

describe('helpers', () => {
  it('reads a busy wait from the run\'s own words only', () => {
    expect(busyWaitMs('Waited 4 s for the page to finish loading.')).toBe(4_000);
    expect(busyWaitMs('The page is still loading after 30 s (spinner).')).toBe(30_000);
    expect(busyWaitMs('something else')).toBe(0);
    expect(busyWaitMs(null)).toBe(0);
  });

  it('reads the stored model time, ignores junk, and falls back to the totals of a one-model run', () => {
    expect(modelTimes({ modelMs: 9_000, modelCalls: 3, models: ['a:b'], modelTime: null })).toEqual([{ model: 'a:b', tiers: [], calls: 3, avgMs: 3_000 }]);
    expect(modelTimes({ modelMs: 9_000, modelCalls: 3, models: ['a:b', 'c:d'], modelTime: null })).toEqual([]);
    expect(modelTimes({ modelMs: 9_000, modelCalls: 3, models: [], modelTime: { 'a:b': { calls: 'x', ms: 1 }, 'c:d': { calls: 2, ms: 1_000 } } })).toEqual([{ model: 'c:d', tiers: [], calls: 2, avgMs: 500 }]);
  });

  it('maps a bare model id and a legacy snapshot to their tiers', () => {
    const of = tiersByModel({ tiers: { fast: { provider: 'openai', model: 'mini' }, standard: { provider: null, model: 'qwen' } } });
    expect(of('openai:mini')).toEqual(['fast']);
    expect(of('local:qwen')).toEqual(['standard']);
    expect(tiersByModel(null)('x:y')).toEqual([]);
  });
});
