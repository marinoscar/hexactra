// E62.3 (#1398): the owner's opt-in masked round record. Without the port nothing is built or called and the model reads exactly the same
// input; with it each round is handed over once, before the model call, with its round, the sequence its first step takes, the tier and
// the plan item in progress; a port that throws changes nothing.
import { z } from 'zod';

import { defineRunnerTool, planTool, type HarnessMemory, type LoopProfile, type RoundStateRecord, type RunContext } from '../src';
import { runLoop } from '../src/engine';
import { currentPlanItem } from '../src/plan';
import { fakeRun, ScriptedModel, textProfile } from '../src/testing';

type Ctx = RunContext<HarnessMemory, Record<string, never>>;

const echo = defineRunnerTool({
  name: 'echo',
  group: 'test',
  description: 'Say a thing back.',
  parameters: z.object({ text: z.string() }),
  execute: async (ctx: Ctx, { text }) => {
    await ctx.record('action', 'echo', { text }, true, 'echoed', Date.now());
    return `echo: ${text}`;
  },
});
const finish = defineRunnerTool({
  name: 'finish',
  group: 'control',
  description: 'End the run.',
  parameters: z.object({ success: z.boolean(), result: z.string() }),
  execute: async (ctx: Ctx, { success, result }) => {
    ctx.state.finished = { success, result };
    ctx.state.stop = 'finish';
    await ctx.record('finish', null, null, success, result, Date.now());
    return 'Finished.';
  },
});
const tools = [echo as never, planTool as never, finish as never];
const PLAN = { items: [{ id: null, text: 'Open the bills page', status: 'doing' }, { id: null, text: 'Download the bill', status: null }], update: null };

const script = () =>
  new ScriptedModel([
    [
      ['plan', PLAN],
      ['echo', { text: 'a' }],
      ['echo', { text: 'b' }],
    ],
    [['echo', { text: 'c' }]],
    [
      ['plan', { items: null, update: [{ id: 'p1', status: 'done', note: null }, { id: 'p2', status: 'done', note: null }] }],
      ['finish', { success: true, result: 'Done.' }],
    ],
  ]);

/** A profile that counts how often its round view is asked for. */
function counting(): { profile: LoopProfile<Ctx>; asked: () => number } {
  let n = 0;
  const profile: LoopProfile<Ctx> = {
    ...textProfile<Ctx>(tools),
    roundState: () => {
      n += 1;
      return { marks: `Marks:\n[1] link "Bills" (${n})`, url: 'https://shop.example.test/account', shown: true };
    },
  };
  return { profile, asked: () => n };
}

describe('the round record port (E62.3)', () => {
  it('without the port, the toolset view is never asked for and the model reads the same input', async () => {
    const plainModel = script();
    const plain = fakeRun({ model: plainModel });
    await runLoop(plain.ctx, textProfile<Ctx>(tools) as never);

    const offModel = script();
    const off = fakeRun({ model: offModel });
    const { profile, asked } = counting();
    await runLoop(off.ctx, profile as never);
    expect(asked()).toBe(0);
    expect(offModel.requests.map((r) => r.input)).toEqual(plainModel.requests.map((r) => r.input));

    // With the port: the same input again (the record is a side channel).
    const onModel = script();
    const seen: RoundStateRecord[] = [];
    const on = fakeRun({ model: onModel, ports: { roundStates: { record: (r) => void seen.push(r) } } });
    await runLoop(on.ctx, counting().profile as never);
    expect(onModel.requests.map((r) => r.input)).toEqual(plainModel.requests.map((r) => r.input));
    expect(seen).toHaveLength(3);
  });

  it('hands each round over with its round, first step sequence, tier, plan item and view', async () => {
    const seen: RoundStateRecord[] = [];
    const run = fakeRun({ model: script(), ports: { roundStates: { record: (r) => void seen.push(r) } } });
    await runLoop(run.ctx, counting().profile as never);
    expect(seen.map((r) => r.round)).toEqual([1, 2, 3]);
    expect(seen.map((r) => r.tier)).toEqual(['standard', 'standard', 'standard']);
    // No plan in round 1; the plan the model set in round 1 is in progress from round 2.
    expect(seen[0]!.planItem).toBeNull();
    expect(seen[1]!.planItem).toEqual({ id: 'p1', text: 'Open the bills page' });
    expect(seen[1]!.view).toEqual({ marks: 'Marks:\n[1] link "Bills" (2)', url: 'https://shop.example.test/account', shown: true });
    // The join key: the steps of round r are seq_r up to seq_{r+1}, exclusive.
    const rows = run.store.rows();
    const stepsOf = (i: number) => rows.filter((s) => s.seq >= seen[i]!.seq && (i + 1 >= seen.length || s.seq < seen[i + 1]!.seq)).map((s) => s.action);
    expect(stepsOf(0)).toEqual(['plan', 'echo', 'echo']);
    expect(stepsOf(1)).toEqual(['echo']);
    expect(stepsOf(2)[0]).toBe('plan');
  });

  it('a port or a view that throws changes nothing', async () => {
    const plainModel = script();
    const plain = fakeRun({ model: plainModel });
    const plainOut = await runLoop(plain.ctx, textProfile<Ctx>(tools) as never);
    const model = script();
    const run = fakeRun({
      model,
      ports: {
        roundStates: {
          record: () => {
            throw new Error('store down');
          },
        },
      },
    });
    const profile: LoopProfile<Ctx> = {
      ...textProfile<Ctx>(tools),
      roundState: () => {
        throw new Error('no view');
      },
    };
    expect(await runLoop(run.ctx, profile as never)).toBe(plainOut);
    expect(model.requests.map((r) => r.input)).toEqual(plainModel.requests.map((r) => r.input));
    expect(run.store.rows().map((r) => r.action)).toEqual(plain.store.rows().map((r) => r.action));
  });

  it('the current plan item is the first one in progress', () => {
    expect(currentPlanItem(null)).toBeNull();
    expect(currentPlanItem({ version: 1, items: [{ id: 'p1', text: 'a', status: 'done' }, { id: 'p2', text: 'b', status: 'pending' }] })).toBeNull();
    expect(currentPlanItem({ version: 1, items: [{ id: 'p1', text: 'a', status: 'done' }, { id: 'p2', text: 'b', status: 'doing' }, { id: 'p3', text: 'c', status: 'doing' }] })?.id).toBe('p2');
  });
});
