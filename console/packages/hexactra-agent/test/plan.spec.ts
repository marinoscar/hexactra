// The run plan (E60.1, #1333): set and updated by the agent, recited at the end of every round (after a chunk boundary, a job hop and in the
// wrap-up), stamped from the server's step sequence, a `plan` step per change, the finish check, planning `always`, Secret Material refused,
// Stop and Pause first, and planning `off` adds nothing.
import { z } from 'zod';

import { computeEffectiveBudget, defineRunnerTool, PLAN_HEADING, PLAN_REQUIRED_LINE, planTool, STOPPED_TEXT, type HarnessMemory, type RunContext } from '../src';
import { executeTool, runLoop } from '../src/engine';
import { GatePipeline } from '../src/gate-pipeline';
import { fakeRun, ScriptedModel, textProfile } from '../src/testing';

type Ctx = RunContext<HarnessMemory, Record<string, never>>;

const echo = defineRunnerTool({
  name: 'echo',
  group: 'test',
  description: 'Say a thing back.',
  parameters: z.object({ text: z.string() }),
  execute: async (ctx: Ctx, { text }) => {
    await ctx.record('action', 'echo', { text }, true, `echoed ${text.length} characters`, Date.now());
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
const pipeline = new GatePipeline<Ctx>();
const call = (ctx: Ctx, tool: unknown, args: unknown) => executeTool(ctx, tool as never, args, pipeline);
const ITEMS = { items: [{ text: 'Read the profile and About' }, { text: 'Read Experience' }, { text: 'Write the document' }] };

describe('run plan: set, recited, stamped', () => {
  it('chunk 2 reads the plan at the end of its input, after the steps used, labelled as data', async () => {
    const model = new ScriptedModel([[['plan', ITEMS], ['echo', { text: 'x' }]], [['finish', { success: false, result: 'Stopped early.' }]]]);
    const run = fakeRun({ model });
    await runLoop(run.ctx, textProfile<Ctx>(tools) as never);
    const [first, second] = model.requests.map((r) => String(r.input));
    expect(first).not.toContain(PLAN_HEADING);
    expect(second).toContain(`${PLAN_HEADING}\n[ ] p1 Read the profile and About\n[ ] p2 Read Experience\n[ ] p3 Write the document\n0 of 3 done.`);
    // Recited last: the status comes after the round text.
    expect(second.lastIndexOf(PLAN_HEADING)).toBeGreaterThan(second.indexOf('Steps used'));
    expect(run.store.memory?.plan?.items.map((i) => i.id)).toEqual(['p1', 'p2', 'p3']);
    const step = run.store.rows().find((r) => r.action === 'plan')!;
    expect(step).toMatchObject({ kind: 'plan', ok: true, summary: 'Plan set: 3 items (0 of 3 done).' });
    // Not an action: a plan call leaves the step count alone.
    const fresh = fakeRun();
    await call(fresh.ctx as Ctx, planTool, ITEMS);
    expect(fresh.ctx.state.stepCount).toBe(0);
  });

  it('updates statuses by id, stamps start and end from the step sequence, and records each change', async () => {
    const run = fakeRun();
    const c = run.ctx as Ctx;
    await call(c, planTool, ITEMS);
    c.state.seq = 7;
    expect(await call(c, planTool, { update: [{ id: 'p1', status: 'doing' }] })).toMatch(/^Saved\. 0 of 3 done/);
    c.state.seq = 12;
    await call(c, planTool, { update: [{ id: 'p1', status: 'done' }, { id: 'p2', status: 'blocked', note: 'Section hidden' }] });
    const [p1, p2] = c.memory.plan!.items;
    expect(p1).toMatchObject({ status: 'done', startSeq: 7, endSeq: 12 });
    expect(p2).toMatchObject({ status: 'blocked', note: 'Section hidden', startSeq: 12, endSeq: 12 });
    expect(c.memory.plan!.version).toBe(3);
    expect(run.store.rows().filter((r) => r.action === 'plan').map((r) => r.summary)).toEqual([
      'Plan set: 3 items (0 of 3 done).',
      'Plan p1 doing: Read the profile and About (0 of 3 done).',
      'Plan p1 done: Read the profile and About; p2 blocked: Read Experience (1 of 3 done).',
    ]);
    expect(await call(c, planTool, { update: [{ id: 'p3', status: 'blocked' }] })).toBe('Not saved: p3 is blocked; say why in note.');
    expect(await call(c, planTool, { update: [{ id: 'p9', status: 'done' }] })).toMatch(/^Not saved: no item p9\./);
    expect(await call(c, planTool, {})).toContain('[x] p1 Read the profile and About\n[!] p2 Read Experience (Section hidden)\n[ ] p3 Write the document');
  });

  it('a revision keeps items by id, adds new ids after the highest and says what changed', async () => {
    const run = fakeRun();
    const c = run.ctx as Ctx;
    await call(c, planTool, ITEMS);
    await call(c, planTool, { update: [{ id: 'p1', status: 'done' }] });
    await call(c, planTool, { items: [{ id: 'p1', text: 'Read the profile and About' }, { text: 'Read Education' }, { id: 'p3', text: 'Write the document' }] });
    expect(c.memory.plan!.items.map((i) => `${i.id}:${i.status}`)).toEqual(['p1:done', 'p4:pending', 'p3:pending']);
    expect(run.store.rows().at(-1)!.summary).toBe('Plan revised: 3 items (1 added, 1 removed) (1 of 3 done).');
  });

  it('a job that takes the run over reads the plan from the stored memory', async () => {
    const first = fakeRun();
    await call(first.ctx as Ctx, planTool, ITEMS);
    const model = new ScriptedModel([[['finish', { success: false, result: 'x' }]]]);
    const resumed = fakeRun({ model, memory: first.store.memory! });
    await runLoop(resumed.ctx, textProfile<Ctx>(tools) as never);
    expect(String(model.requests[0]!.input)).toContain(`${PLAN_HEADING}\n[ ] p1`);
  });

  it('the wrap-up call reads it too', async () => {
    const model = new ScriptedModel([[['plan', ITEMS], ['echo', { text: 'x' }]], [['finish', { success: false, result: 'Partial.' }]]]);
    const run = fakeRun({ model, policy: { effectiveBudget: computeEffectiveBudget({ maxActions: 1, maxModelCalls: null, maxActiveMinutes: null, maxInputTokens: null, maxOutputTokens: null, maxCostUsd: null, warnAtPercent: 80 }, null) } });
    await runLoop(run.ctx, textProfile<Ctx>(tools) as never);
    expect(model.requests.at(-1)!.tools.map((t) => t.name)).toEqual(['finish']);
    expect(String(model.requests.at(-1)!.input)).toContain(`${PLAN_HEADING}\n[ ] p1`);
  });
});

describe('run plan: the finish check', () => {
  it('refuses a success finish with open items once, then lets the next one through and records what was open', async () => {
    const run = fakeRun();
    const c = run.ctx as Ctx;
    await call(c, planTool, ITEMS);
    await call(c, planTool, { update: [{ id: 'p1', status: 'done' }, { id: 'p2', status: 'doing' }] });
    const out = await call(c, finish, { success: true, result: 'Done.' });
    expect(out).toBe('Not finished: your plan still has open items:\n[>] p2 Read Experience\n[ ] p3 Write the document\nDo them, or mark them done or blocked (with a note) with plan. If they truly cannot be done, call finish again and say why in the result.');
    expect(c.state.finished).toBeFalsy();
    expect(run.store.rows().at(-1)).toMatchObject({ kind: 'note', action: 'plan', ok: false, summary: 'finish was refused: 2 plan items open (p2, p3).' });
    expect(await call(c, finish, { success: true, result: 'Done; Experience was hidden.' })).toBe('Finished.');
    expect(run.store.rows().map((r) => r.summary)).toContain('Finished with 2 plan items open: p2, p3.');
  });

  it('never stops a failure finish, a finish with everything done, or the wrap-up', async () => {
    const run = fakeRun();
    const c = run.ctx as Ctx;
    await call(c, planTool, { items: [{ text: 'One' }] });
    expect(await call(c, finish, { success: false, result: 'Could not.' })).toBe('Finished.');
    const done = fakeRun();
    await call(done.ctx as Ctx, planTool, { items: [{ text: 'One', status: 'done' }] });
    expect(await call(done.ctx as Ctx, finish, { success: true, result: 'Done.' })).toBe('Finished.');
    const wrap = fakeRun();
    await call(wrap.ctx as Ctx, planTool, { items: [{ text: 'One' }] });
    wrap.ctx.state.wrappingUp = true;
    expect(await call(wrap.ctx as Ctx, finish, { success: true, result: 'Done.' })).toBe('Finished.');
  });
});

describe('run plan: planning always and off', () => {
  it('always: the first round asks for a plan, and another tool is refused (twice at most) until there is one', async () => {
    const model = new ScriptedModel([[['echo', { text: 'x' }]], [['plan', ITEMS], ['echo', { text: 'y' }]], [['finish', { success: false, result: 'x' }]]]);
    const run = fakeRun({ model, policy: { planning: 'always' } });
    await runLoop(run.ctx, textProfile<Ctx>(tools) as never);
    expect(String(model.requests[0]!.input)).toContain(PLAN_REQUIRED_LINE);
    const rows = run.store.rows();
    expect(rows.find((r) => r.summary.startsWith('echo was refused'))).toMatchObject({ ok: false, summary: 'echo was refused: this task asks for a plan first (1 of 2).' });
    expect(rows.filter((r) => r.action === 'echo').map((r) => r.summary)).toEqual(['echoed 1 characters']);
    const c = fakeRun({ policy: { planning: 'always' } }).ctx as Ctx;
    expect(await call(c, echo, { text: 'a' })).toBe(`Not run: ${PLAN_REQUIRED_LINE}`);
    expect(await call(c, echo, { text: 'a' })).toBe(`Not run: ${PLAN_REQUIRED_LINE}`);
    expect(await call(c, echo, { text: 'a' })).toBe('echo: a');
  });

  it('off: the tool is not offered and no round mentions a plan', async () => {
    const model = new ScriptedModel([[['echo', { text: 'x' }]], [['finish', { success: true, result: 'Done.' }]]]);
    const run = fakeRun({ model, policy: { planning: 'off' } });
    expect(await runLoop(run.ctx, textProfile<Ctx>(tools) as never)).toBe('succeeded');
    for (const r of model.requests) {
      expect(r.tools.map((t) => t.name)).not.toContain('plan');
      expect(String(r.input)).not.toMatch(/plan/i);
    }
  });

  it('auto without a plan: nothing about a plan in any round', async () => {
    const model = new ScriptedModel([[['echo', { text: 'x' }]], [['finish', { success: true, result: 'Done.' }]]]);
    const run = fakeRun({ model });
    await runLoop(run.ctx, textProfile<Ctx>(tools) as never);
    for (const r of model.requests) expect(String(r.input)).not.toContain(PLAN_HEADING);
  });
});

describe('run plan: Secret Material, limits, Stop', () => {
  it('refuses a secret-looking item or note and stores nothing', async () => {
    const run = fakeRun();
    const c = run.ctx as Ctx;
    expect(await call(c, planTool, { items: [{ text: 'Type password: hunter2' }] })).toMatch(/^Not saved: the text looks like/);
    expect(c.memory.plan).toBeUndefined();
    expect(JSON.stringify(run.store.rows())).not.toContain('hunter2');
  });

  it('bounds items and their text in the schema', () => {
    const schema = planTool.parameters as z.ZodTypeAny;
    expect(schema.safeParse({ items: Array.from({ length: 31 }, () => ({ text: 'x' })) }).success).toBe(false);
    expect(schema.safeParse({ items: [{ text: 'x'.repeat(201) }] }).success).toBe(false);
  });

  it('Stop comes first: nothing is saved or recorded', async () => {
    const run = fakeRun();
    const c = run.ctx as Ctx;
    (c.ports.control as { requested: boolean }).requested = true;
    expect(await call(c, planTool, ITEMS)).toBe(STOPPED_TEXT);
    expect(c.memory.plan).toBeUndefined();
    expect(run.store.rows()).toHaveLength(0);
  });
});
