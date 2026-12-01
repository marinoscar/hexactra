// The run's tools by name for a tool that runs others (E58.27, #1278): bound only when such a tool is offered; each call goes through
// `executeTool`; the answer says what the run's records say; the observer sees the inner calls, never the outer one.
import { z } from 'zod';

import { defineRunnerTool, GatePipeline, ToolRegistry, type HarnessMemory, type ObserverPort, type RunContext } from '../src';
import { executeTool, offerTools } from '../src/engine';
import { fakeRun } from '../src/testing';

type Ctx = RunContext<HarnessMemory, Record<string, never>>;
const inner = (name: string, opts: { ok?: boolean; intent?: 'plain' | 'gated'; fill?: true } = {}) =>
  defineRunnerTool({
    name,
    group: 'test',
    description: '',
    parameters: z.object({ n: z.number() }),
    ...(opts.fill ? { batch: 'fill' as const } : {}),
    execute: async (ctx: Ctx) => {
      if (opts.intent) await ctx.openIntent(name, {}, opts.intent === 'gated' ? ({ host: 'a.example.test', category: 'payment', label: 'Pay' } as never) : null);
      await ctx.record('action', name, {}, opts.ok ?? true, name, Date.now());
      return `${name} done`;
    },
  });
const outer = defineRunnerTool({ name: 'plan', group: 'test', description: '', parameters: z.object({}), runsTools: true, execute: async (ctx: Ctx) => (await ctx.tools!.run('a', { n: 1 })).text });

function setup(tools: ReturnType<typeof inner>[], observer?: ObserverPort) {
  const run = fakeRun();
  if (observer) (run.ctx.ports as { observer?: ObserverPort }).observer = observer;
  const registry = new ToolRegistry<Ctx>().registerAll([...tools, outer] as never);
  const pipeline = new GatePipeline<Ctx>([]);
  offerTools(run.ctx as Ctx, registry, pipeline);
  return { run, ctx: run.ctx as Ctx, pipeline };
}

describe('the tool runner', () => {
  it('is not bound when no offered tool runs others', () => {
    const run = fakeRun();
    offerTools(run.ctx as Ctx, new ToolRegistry<Ctx>().registerAll([inner('a')] as never), new GatePipeline<Ctx>([]));
    expect(run.ctx.tools).toBeUndefined();
  });

  it('checks without running: an unknown tool, a tool that runs others, arguments that do not fit', () => {
    const { ctx } = setup([inner('a')]);
    expect(ctx.tools!.check('a', { n: 1 })).toBeNull();
    expect(ctx.tools!.check('nope', {})).toBe('nope is not a tool of this run');
    expect(ctx.tools!.check('plan', {})).toBe('plan is not a tool of this run');
    expect(ctx.tools!.check('a', { n: 'x' })).toMatch(/^the arguments for a do not fit it \(n: /);
  });

  it('says what the records say: a failed step, an intent and whether a gate named it, fill', async () => {
    const { ctx } = setup([inner('a', { fill: true }), inner('b', { ok: false }), inner('c', { intent: 'plain' }), inner('d', { intent: 'gated' })]);
    expect(await ctx.tools!.run('a', { n: 1 })).toEqual({ text: 'a done', failed: false, fill: true, intent: false, gatedIntent: false, ended: false });
    expect(await ctx.tools!.run('b', { n: 1 })).toMatchObject({ failed: true, fill: false });
    expect(await ctx.tools!.run('c', { n: 1 })).toMatchObject({ intent: true, gatedIntent: false });
    expect(await ctx.tools!.run('d', { n: 1 })).toMatchObject({ intent: true, gatedIntent: true });
  });

  it('checks Stop first, through executeTool: nothing runs and the turn has ended', async () => {
    const { ctx, run } = setup([inner('a')]);
    run.control.requested = true;
    const r = await ctx.tools!.run('a', { n: 1 });
    expect(r).toMatchObject({ ended: true, failed: false });
    expect(r.text).toMatch(/^Stopped/);
    expect(run.store.steps.size).toBe(0);
  });

  it('lets the observer see the inner calls, not the tool that ran them', async () => {
    const seen: string[] = [];
    const { ctx, pipeline } = setup([inner('a')], { toolCall: async (o) => void seen.push(o.tool) });
    expect(await executeTool(ctx, outer as never, {}, pipeline)).toBe('a done');
    expect(seen).toEqual(['a']);
  });
});
