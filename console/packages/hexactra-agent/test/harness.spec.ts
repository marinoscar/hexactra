// The generic agent harness on its own (E38.5, #586): the gate pipeline, the one wrapper around every tool call, the input builder, checkpoints and
// crash recovery, and the loop, against the in-memory fakes. No database, no browser, no model, no NestJS: this is what a second host runs on.
import { z } from 'zod';

import {
  buildRoundText,
  buildStatus,
  composeInstructions,
  computeEffectiveBudget,
  defineRunnerTool,
  GatePipeline,
  inCommitTool,
  LeaseLost,
  PAUSED_TEXT,
  reconcileSteps,
  STOPPED_TEXT,
  ToolRegistry,
  type Gate,
  type RunContext,
  type HarnessMemory,
} from '../src';
import { executeTool, offerTools, runLoop } from '../src/engine';
import { fakeRun, ScriptedModel, textProfile } from '../src/testing';

type Ctx = RunContext<HarnessMemory, Record<string, never>>;

/** A trivial tool defined by the test: it records a step, as a real one does through the context. */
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

const allow = (name: string, order: string[], data?: unknown): Gate<Ctx> => ({
  name,
  check: async () => {
    order.push(`gate:${name}`);
    return { kind: 'allow', data };
  },
});

describe('the gate pipeline', () => {
  const gated = (names: string[]) => defineRunnerTool({ name: 't', group: 'test', description: '', parameters: z.object({}), gated: Object.fromEntries(names.map((n) => [n, () => ({ for: n })])), execute: () => 'ran' });

  it('runs the gates a tool names in the order its map lists them and hands their data to the tool', async () => {
    const { ctx } = fakeRun();
    const order: string[] = [];
    const pipeline = new GatePipeline<Ctx>([allow('site', order, 1), allow('risk', order, 2)]);
    expect(await pipeline.run(ctx, gated(['risk', 'site']) as never, {})).toEqual({ kind: 'allow', decision: { risk: 2, site: 1 } });
    expect(order).toEqual(['gate:risk', 'gate:site']);
  });

  it('stops at the first gate that does not allow, and runs no later gate', async () => {
    const { ctx } = fakeRun();
    const order: string[] = [];
    const refusing: Gate<Ctx> = { name: 'site', check: async () => (order.push('gate:site'), { kind: 'refuse', text: 'no' }) };
    const pipeline = new GatePipeline<Ctx>([refusing, allow('risk', order)]);
    expect(await pipeline.run(ctx, gated(['site', 'risk']) as never, {})).toEqual({ kind: 'refuse', text: 'no' });
    expect(order).toEqual(['gate:site']);
  });

  it('gives a gate the request the tool built for it', async () => {
    const { ctx } = fakeRun();
    const seen: unknown[] = [];
    const spy: Gate<Ctx> = { name: 'site', check: async (_c, request) => (seen.push(request), { kind: 'allow' }) };
    await new GatePipeline<Ctx>([spy]).run(ctx, gated(['site']) as never, {});
    expect(seen).toEqual([{ for: 'site' }]);
  });

  it('never lets a tool run ungated: a tool that names a gate nobody registered is an error', async () => {
    const { ctx } = fakeRun();
    await expect(new GatePipeline<Ctx>().run(ctx, gated(['risk']) as never, {})).rejects.toThrow(/"risk".*not registered/);
  });

  it('refuses two gates of one name', () => {
    expect(() => new GatePipeline<Ctx>([allow('a', []), allow('a', [])])).toThrow(/twice/);
  });
});

describe('executeTool: the one wrapper around every tool call', () => {
  const pipelineOf = (...gates: Gate<Ctx>[]) => new GatePipeline<Ctx>(gates);

  it('checks Stop, then Pause, before anything else: nothing is gated, traced, executed or recorded', async () => {
    const run = fakeRun();
    const order: string[] = [];
    const tool = defineRunnerTool({ name: 'echo', group: 'test', description: '', parameters: z.object({}), gated: { site: () => 1 }, execute: () => (order.push('executed'), 'ran') });
    const pipeline = pipelineOf(allow('site', order));
    run.control.requested = true;
    expect(await executeTool(run.ctx, tool as never, {}, pipeline as never)).toBe(STOPPED_TEXT);
    expect(run.ctx.state.stop).toBe('cancel');
    run.control.requested = false;
    run.control.pauseRequested = true;
    run.ctx.state.stop = null;
    expect(await executeTool(run.ctx, tool as never, {}, pipeline as never)).toBe(PAUSED_TEXT);
    expect(run.ctx.state.stop).toBe('owner_pause');
    expect(order).toEqual([]);
    expect(run.telemetry.calls).toEqual([]);
    expect(run.store.rows()).toEqual([]);
  });

  it('opens the trace span, then runs the gates, then the tool, in that order', async () => {
    const run = fakeRun();
    const order: string[] = [];
    const toolCall = run.telemetry.toolCall.bind(run.telemetry);
    run.telemetry.toolCall = (name, fn) => (order.push(`span:${name}`), toolCall(name, fn));
    const tool = defineRunnerTool({ name: 'echo', group: 'test', description: '', parameters: z.object({}), gated: { site: () => 1 }, execute: () => (order.push('executed'), 'ran') });
    expect(await executeTool(run.ctx, tool as never, {}, pipelineOf(allow('site', order)) as never)).toBe('ran');
    expect(order).toEqual(['span:echo', 'gate:site', 'executed']);
  });

  it('records a refusal as a failed step and does not run the tool', async () => {
    const run = fakeRun();
    let executed = false;
    const refuse: Gate<Ctx> = { name: 'site', check: async () => ({ kind: 'refuse', text: 'Refused: not allowed.', step: { action: 'navigate', args: { url: 'https://x.test/' }, summary: 'refused by policy', reasoning: 'because' } }) };
    const tool = defineRunnerTool({ name: 'navigate', group: 'test', description: '', parameters: z.object({}), gated: { site: () => 1 }, execute: () => ((executed = true), 'ran') });
    expect(await executeTool(run.ctx, tool as never, {}, pipelineOf(refuse) as never)).toBe('Refused: not allowed.');
    expect(executed).toBe(false);
    expect(run.ctx.state.stepCount).toBe(1);
    expect(run.store.rows()).toMatchObject([{ seq: 1, kind: 'action', action: 'navigate', ok: false, summary: 'refused by policy', phase: 'done' }]);
  });

  it('opens the question of an ask verdict and tells the model to wait', async () => {
    const run = fakeRun();
    const ask: Gate<Ctx> = { name: 'risk', check: async () => ({ kind: 'ask', question: { kind: 'confirmation', input: 'confirm', prompt: 'Pay 10?' }, text: 'Asked the owner.' }) };
    const tool = defineRunnerTool({ name: 'click', group: 'test', description: '', parameters: z.object({}), gated: { risk: () => 1 }, execute: () => 'ran' });
    expect(await executeTool(run.ctx, tool as never, {}, pipelineOf(ask) as never)).toBe('Asked the owner.');
    expect(run.questions.opened).toMatchObject([{ prompt: 'Pay 10?' }]);
    expect(run.ctx.state).toMatchObject({ stop: 'pause', handoffId: 'handoff-1' });
  });

  it('waits on a question that has no browser handoff, and records only its one-line summary (E39.7)', async () => {
    const run = fakeRun();
    run.questions.noHandoff = true;
    const ask: Gate<Ctx> = { name: 'connection', check: async () => ({ kind: 'ask', question: { kind: 'confirmation', input: 'confirm', prompt: 'To: person-b@example.test\nMessage: PRIVATE-BODY-TEXT', stepSummary: 'approval of: send an email from Work to 1 recipient', action: { tool: 'mail_send' } }, text: 'Asked the owner.' }) };
    const tool = defineRunnerTool({ name: 'mail_send', group: 'connection', description: '', parameters: z.object({}), gated: { connection: () => 1 }, execute: () => 'sent' });
    expect(await executeTool(run.ctx, tool as never, {}, pipelineOf(ask) as never)).toBe('Asked the owner.');
    // The run is to wait for the person even though there is no handoff id to wait on.
    expect(run.ctx.state).toMatchObject({ stop: 'pause', handoffId: null, handoffAsk: { prompt: 'approval of: send an email from Work to 1 recipient', kind: 'confirmation', input: 'confirm' } });
    expect(run.ctx.memory.askedPrompt).toBe('approval of: send an email from Work to 1 recipient');
    const dump = JSON.stringify(run.store.rows());
    expect(dump).toContain('approval of: send an email from Work to 1 recipient');
    expect(dump).not.toContain('PRIVATE-BODY-TEXT');
  });

  it('marks a commit-class tool for the duration of its call and no other', async () => {
    const run = fakeRun();
    const seen: Record<string, boolean> = {};
    const mk = (name: string, commits: boolean) => defineRunnerTool({ name, group: 'test', description: '', parameters: z.object({}), commits, execute: () => ((seen[name] = inCommitTool()), 'ok') });
    await executeTool(run.ctx, mk('sends', true) as never, {}, pipelineOf() as never);
    await executeTool(run.ctx, mk('reads', false) as never, {}, pipelineOf() as never);
    expect(seen).toEqual({ sends: true, reads: false });
    expect(inCommitTool()).toBe(false);
  });

  it('writes an intent row before a commit-class action is sent, finishes it after, and stops when the run was taken', async () => {
    const run = fakeRun();
    const intent = await run.ctx.openIntent('click', { selector: '#pay' }, { category: 'payment', label: 'Pay now', host: 'shop.example.test' });
    expect(intent).toBe(1);
    expect(run.store.rows()).toMatchObject([{ seq: 1, phase: 'intent', ok: true, summary: "about to press 'Pay now'" }]);
    await run.ctx.record('action', 'click', { selector: '#pay' }, true, 'done', Date.now(), undefined, undefined, intent);
    expect(run.store.rows()).toMatchObject([{ seq: 1, phase: 'done', summary: 'done' }]);
    run.store.lost = true;
    expect(await run.ctx.openIntent('click', { selector: '#pay' }, null)).toBeNull();
    expect(run.ctx.state.stop).toBe('lease');
  });
});

describe('the input builder and the instructions: the stable prefix', () => {
  const base = { goal: 'Book a table', aboutOwner: 'About the owner: likes window seats.', context: undefined, contextLines: ['Allowed sites: any.'], logLines: 60, warnings: [], confirmedTarget: null };

  it('keeps everything before the progress log byte-identical between rounds, and puts the changing tail last', () => {
    const round1 = buildRoundText({ ...base, log: ['1. navigate → ok'] });
    const round2 = buildRoundText({ ...base, log: ['1. navigate → ok', '2. click → ok'] });
    const prefix = (t: string) => t.slice(0, t.indexOf('Progress so far'));
    expect(prefix(round1)).toBe(prefix(round2));
    expect(prefix(round1)).toBe('Goal: Book a table\n\nAbout the owner: likes window seats.\n\nAllowed sites: any.\n\n');
    // The volatile status is a separate part the model reads after the screenshots.
    expect(buildStatus({ stepCount: 2, actionsLimit: 100, askLine: null })).toBe('Steps used: 2 of 100.');
    expect(buildStatus({ stepCount: 2, actionsLimit: null, askLine: 'Ask rules: none.' })).toBe('Steps used: 2 (no limit).\nAsk rules: none.');
  });

  it('shows only the last lines of the log, warnings and a nudge after the approval line, and ends with the instruction to continue', () => {
    const log = Array.from({ length: 5 }, (_, i) => `${i + 1}. step`);
    const text = buildRoundText({ ...base, log, logLines: 2, warnings: ['Budget warning.'], nudge: 'Try another way.', confirmedTarget: { category: 'payment', label: 'Pay now', host: null } });
    expect(text).toContain('Progress so far (latest last):\n4. step\n5. step');
    expect(text).not.toContain('3. step');
    expect(text.endsWith("The person approved one step: pressing 'Pay now' (payment). Any other commitment needs its own confirmation.\n\nBudget warning.\n\nTry another way.\n\nContinue toward the goal.")).toBe(true);
    expect(buildRoundText({ ...base, log: [] })).toContain('Nothing has been done yet. Start by navigating or observing the page.');
  });

  it('composes the instructions from sections, and adds the tools usage notes after them, deterministically', () => {
    expect(composeInstructions({ identity: 'A', families: [], sections: ['B'] })).toBe('A\n\nB');
    expect(composeInstructions({ identity: 'A', families: [], sections: ['B'], usageNotes: ['use x first', 'then y'] })).toBe('A\n\nB\n\nTool notes:\n- use x first\n- then y');
    expect(composeInstructions({ identity: 'A', families: [], sections: [], usageNotes: ['n'] })).toBe(composeInstructions({ identity: 'A', families: [], sections: [], usageNotes: ['n'] }));
  });

  it('offers the tools of the registry in registration order, hides the ones that are not available, and collects usage notes', () => {
    const { ctx } = fakeRun();
    const t = (name: string, extra: object = {}) => defineRunnerTool({ name, group: 'test', description: '', parameters: z.object({}), execute: () => name, ...extra });
    const registry = new ToolRegistry<Ctx>().registerAll([t('b', { usage: 'b is for x' }) as never, t('a', { available: () => false }) as never, t('c') as never]);
    expect(registry.list(ctx).map((x) => x.name)).toEqual(['b', 'c']);
    expect(registry.usageNotes(ctx)).toEqual(['b is for x']);
    expect(() => registry.register(t('b') as never)).toThrow(/twice/);
  });

  it('offers a tool to the model strict unless it says it is not (a third party\'s schema has optional fields strict mode refuses)', () => {
    const { ctx } = fakeRun();
    const t = (name: string, extra: object = {}) => defineRunnerTool({ name, group: 'test', description: '', parameters: z.object({}), execute: () => name, ...extra });
    const registry = new ToolRegistry<Ctx>().registerAll([t('own') as never, t('theirs', { strict: false }) as never]);
    const offered = offerTools(ctx, registry, new GatePipeline<Ctx>());
    expect(offered.map((o) => [o.name, 'strict' in o ? o.strict : 'absent'])).toEqual([['own', 'absent'], ['theirs', false]]);
  });
});

describe('the loop: a scripted goal runs to completion with only the harness and one trivial tool', () => {
  it('succeeds, records every step once, and keeps the instructions and the stable prefix identical across rounds', async () => {
    const model = new ScriptedModel([[['echo', { text: 'hello' }]], [['echo', { text: 'again' }], ['finish', { success: true, result: 'All done.' }]]]);
    const run = fakeRun({ model });
    const outcome = await runLoop(run.ctx, textProfile<Ctx>([echo as never, finish as never]) as never);
    expect(outcome).toBe('succeeded');
    expect(run.store.finished).toEqual({ to: 'succeeded', patch: { result: 'All done.', stopReason: 'finished' } });
    expect(run.store.rows().map((r) => `${r.seq}:${r.kind}:${r.action ?? '-'}`)).toEqual(['1:action:echo', '2:action:echo', '3:finish:-', '4:end:-']);
    expect(run.ctx.state.stepCount).toBe(3);
    // The model was called twice; the tools offered and the instructions did not change.
    expect(model.requests).toHaveLength(2);
    expect(new Set(model.requests.map((r) => r.instructions)).size).toBe(1);
    expect(model.requests[0]!.tools.map((t) => t.name)).toEqual(['echo', 'finish']);
    const [first, second] = model.requests.map((r) => String(r.input));
    // The prefix ends where the progress log starts (or the line that says there is none yet).
    const prefix = (t: string) => t.slice(0, t.search(/Progress so far|Nothing has been done yet/));
    expect(prefix(first!)).toBe('Goal: Do the thing\n\n');
    expect(prefix(first!)).toBe(prefix(second!));
    expect(first).toContain('Nothing has been done yet.');
    expect(second).toContain('1. echo {"text_length":5} → ok: echoed 5 characters');
    expect(first).toMatch(/Steps used: 0 \(no limit\)\.$/);
    expect(second).toMatch(/Steps used: 1 \(no limit\)\.$/);
    // Spans: one per tool call; the memory the run left is what the next job would read.
    expect(run.telemetry.calls.filter((c) => c.startsWith('tool:'))).toEqual(['tool:echo', 'tool:echo', 'tool:finish']);
    expect(run.store.memory?.log).toHaveLength(3);
  });

  it('is cancelled before anything is asked when the owner pressed Stop', async () => {
    const model = new ScriptedModel([[['echo', { text: 'x' }]]]);
    const run = fakeRun({ model });
    run.control.requested = true;
    expect(await runLoop(run.ctx, textProfile<Ctx>([echo as never, finish as never]) as never)).toBe('cancelled');
    expect(model.requests).toHaveLength(0);
    expect(run.store.finished).toMatchObject({ to: 'cancelled', patch: { error: 'Cancelled by the user', stopReason: 'cancelled' } });
  });

  it('pauses before the next chunk when the owner pressed Pause, and keeps the run', async () => {
    const run = fakeRun();
    run.control.pauseRequested = true;
    expect(await runLoop(run.ctx, textProfile<Ctx>([echo as never, finish as never]) as never)).toBe('paused');
    expect(run.store.paused).toBe(true);
    expect(run.store.finished).toBeNull();
  });

  it('waits for a person when a chunk ends on a question, and tells the owner', async () => {
    const ask = defineRunnerTool({
      name: 'ask',
      group: 'human',
      description: '',
      parameters: z.object({}),
      execute: async (ctx: Ctx) => ((await ctx.askPerson({ kind: 'other', input: 'text', prompt: 'Which size?' }, Date.now())) ? 'Waiting for the person.' : 'Could not reach a person.'),
    });
    const run = fakeRun({ model: new ScriptedModel([[['ask', {}]]]) });
    expect(await runLoop(run.ctx, textProfile<Ctx>([ask as never, finish as never]) as never)).toBe('waiting_human');
    expect(run.store.transitions).toEqual([{ to: 'waiting_human', patch: { handoffId: 'handoff-1', handoffExpiresAt: null } }]);
    expect(run.events.notified).toEqual(['Which size?']);
    expect(run.store.rows().map((r) => r.kind)).toEqual(['handoff']);
  });

  it('asks the model for a last word with only `finish` when a budget is spent, and ends on the typed stop reason', async () => {
    const budget = computeEffectiveBudget({ maxActions: 1, maxModelCalls: null, maxActiveMinutes: null, maxInputTokens: null, maxOutputTokens: null, maxCostUsd: null, warnAtPercent: 80 }, null);
    const model = new ScriptedModel([[['echo', { text: 'one' }]], [['finish', { success: false, result: 'Ran out of steps.' }]]]);
    const run = fakeRun({ model, policy: { effectiveBudget: budget } });
    expect(await runLoop(run.ctx, textProfile<Ctx>([echo as never, finish as never]) as never)).toBe('failed');
    expect(model.requests[1]!.tools.map((t) => t.name)).toEqual(['finish']);
    expect(model.requests[1]!.maxSteps).toBe(1);
    expect(run.store.finished).toMatchObject({ to: 'failed', patch: { result: 'Ran out of steps.', stopReason: 'budget_actions' } });
  });

  it('hands the run on to a new job when this one has worked long enough', async () => {
    const run = fakeRun({ clockStep: 60_000 });
    run.ctx.hopAfterMs = 1;
    expect(await runLoop(run.ctx, textProfile<Ctx>([echo as never, finish as never]) as never)).toBe('continue');
  });

  it('throws LeaseLost when another job took the run in the middle of a chunk, and writes nothing after', async () => {
    // Every conditional write finds the lease gone: the first step is the one that notices.
    const lost = fakeRun({ model: new ScriptedModel([[['echo', { text: 'x' }]]]) });
    lost.store.lost = true;
    await expect(runLoop(lost.ctx, textProfile<Ctx>([echo as never, finish as never]) as never)).rejects.toBeInstanceOf(LeaseLost);
    expect(lost.store.rows()).toEqual([]);
  });
});

describe('escalate once before finishing as failed (E49.4, #961)', () => {
  const profile = () => textProfile<Ctx>([echo as never, finish as never]) as never;

  it('a failed finish with a stronger tier allowed escalates, undoes the finish and goes on with a nudge', async () => {
    const model = new ScriptedModel([
      [['finish', { success: false, result: 'The code did not work.' }]],
      [['echo', { text: 'looked again' }], ['finish', { success: true, result: 'Paid.' }]],
    ]);
    const run = fakeRun({ model });
    expect(await runLoop(run.ctx, profile())).toBe('succeeded');
    expect(run.store.finished).toEqual({ to: 'succeeded', patch: { result: 'Paid.', stopReason: 'finished' } });
    // The give-up is in the trace, then the move to the frontier tier, then the rest of the run.
    expect(run.store.rows().map((r) => `${r.kind}:${r.ok}`)).toEqual(['finish:false', 'routing:true', 'action:true', 'finish:true', 'end:true']);
    expect(run.ctx.tier).toBe('frontier');
    expect(run.store.memory).toMatchObject({ escalations: 1, escalatedBeforeGivingUp: true });
    // The second round ran on the stronger tier, and its input carries the nudge with the model's own words.
    expect(model.requests[1]!.route).toMatchObject({ label: 'frontier', params: { model: 'fake-frontier' } });
    expect(String(model.requests[1]!.input)).toContain('You were about to finish without reaching the goal ("The code did not work.")');
  });

  it('only once: a second failed finish ends the run as failed', async () => {
    const model = new ScriptedModel([[['finish', { success: false, result: 'No.' }]], [['finish', { success: false, result: 'Still no.' }]]]);
    const run = fakeRun({ model });
    expect(await runLoop(run.ctx, profile())).toBe('failed');
    expect(run.store.finished).toMatchObject({ to: 'failed', patch: { result: 'Still no.', error: 'The agent could not reach the goal' } });
    expect(model.requests).toHaveLength(2);
  });

  it('a run already on its max tier, or one out of escalations, finishes as failed at once', async () => {
    // The fake run starts on the standard tier.
    for (const policy of [{ maxTier: 'standard' }, { stall: { maxConsecutiveFailures: 5, maxRepeatedAction: 4, noProgressActions: 12, onStall: 'nudge_then_escalate', maxEscalations: 0 } }] as const) {
      const model = new ScriptedModel([[['finish', { success: false, result: 'Cannot.' }]]]);
      const run = fakeRun({ model, policy: policy as never });
      expect(await runLoop(run.ctx, profile())).toBe('failed');
      expect(model.requests).toHaveLength(1);
      expect(run.store.rows().map((r) => r.kind)).not.toContain('routing');
    }
  });

  it('never after the owner said no: a denied or declined question ends the run as failed, with no retry', async () => {
    const model = new ScriptedModel([[['finish', { success: false, result: 'The owner declined the payment.' }]]]);
    const run = fakeRun({ model });
    run.ctx.memory.ownerDeclined = true;
    expect(await runLoop(run.ctx, profile())).toBe('failed');
    expect(model.requests).toHaveLength(1);
    expect(run.store.rows().map((r) => r.kind)).not.toContain('routing');
  });

  it('a success is never second-guessed', async () => {
    const model = new ScriptedModel([[['finish', { success: true, result: 'Done.' }]]]);
    const run = fakeRun({ model });
    expect(await runLoop(run.ctx, profile())).toBe('succeeded');
    expect(run.store.memory?.escalatedBeforeGivingUp).toBeUndefined();
  });
});

describe('a model that cannot drive a browser moves to a capable one after two stalls (E59.6, #1297)', () => {
  const profile = () => textProfile<Ctx>([echo as never, finish as never]) as never;
  const loop = (text: string) => Array.from({ length: 5 }, () => ['echo', { text }] as [string, unknown]);
  const script = () => new ScriptedModel([loop('a'), loop('b'), [['finish', { success: true, result: 'Read the balance.' }]]] as never);
  const capable = { label: 'cloud:capable', params: { provider: 'cloud', model: 'capable' } };
  const unfit = (run: ReturnType<typeof fakeRun>, withCapable = true) => {
    run.ctx.ports.policy.routing.fit = () => false;
    run.ctx.ports.policy.routing.capable = () => (withCapable ? capable : null);
  };

  it('the second stall on an unfit model moves the run to the capable model, with the cost note in the trace, for the rest of the run', async () => {
    const model = script();
    const run = fakeRun({ model });
    unfit(run);
    expect(await runLoop(run.ctx, profile())).toBe('succeeded');
    const routing = run.store.rows().filter((r) => r.kind === 'routing');
    expect(routing).toHaveLength(1);
    expect(routing[0]!.args).toMatchObject({ from: 'standard', to: 'cloud:capable', kind: 'capable', tier: 'standard' });
    expect(routing[0]!.summary).toContain('It may cost more than the policy\'s model');
    // The first stall was nudged as before; the third round ran on the capable model, and the tier did not change.
    expect(model.requests.map((r) => r.route.label)).toEqual(['standard', 'standard', 'cloud:capable']);
    expect(run.ctx.tier).toBe('standard');
    expect(run.store.memory).toMatchObject({ onCapableModel: true });
    expect(run.store.memory?.log.join('\n')).toContain('Moved to cloud:capable, a model that can drive a browser');
  });

  it('the opt-out is respected: with provider fallback off the stall is answered as before (escalation within the policy)', async () => {
    const model = script();
    const run = fakeRun({ model, policy: { allowProviderFallback: false } });
    unfit(run);
    expect(await runLoop(run.ctx, profile())).toBe('succeeded');
    expect(model.requests.map((r) => r.route.label)).toEqual(['standard', 'standard', 'frontier']);
    expect(run.store.memory?.onCapableModel).toBeUndefined();
  });

  it('nothing changes when the models are fit, unknown, or no capable model exists', async () => {
    for (const setup of ['fit', 'unknown', 'none'] as const) {
      const model = script();
      const run = fakeRun({ model });
      if (setup === 'fit') run.ctx.ports.policy.routing.fit = () => true;
      if (setup !== 'unknown') run.ctx.ports.policy.routing.capable = () => (setup === 'fit' ? capable : null);
      if (setup === 'none') run.ctx.ports.policy.routing.fit = () => false;
      expect(await runLoop(run.ctx, profile())).toBe('succeeded');
      expect(model.requests.map((r) => r.route.label)).toEqual(['standard', 'standard', 'frontier']);
      expect(run.store.memory?.onCapableModel).toBeUndefined();
      if (setup !== 'none') expect(run.store.memory?.tierStalls).toBeUndefined();
    }
  });

  it('a stronger tier with a fit model is escalated to as before', async () => {
    const model = script();
    const run = fakeRun({ model });
    unfit(run);
    run.ctx.ports.policy.routing.fit = (t) => t === 'frontier';
    expect(await runLoop(run.ctx, profile())).toBe('succeeded');
    expect(model.requests.map((r) => r.route.label)).toEqual(['standard', 'standard', 'frontier']);
  });
});

describe('a run stuck on a page hands over instead of failing (E58.9, #1223)', () => {
  const profile = (canTakeOver = true) => ({ ...textProfile<Ctx>([echo as never, finish as never]), canTakeOver: () => canTakeOver }) as never;
  const stuck = { maxTier: 'standard' } as never;

  it('a failed finish after a stall asks the owner to take over (the usual takeover, tagged stall) and waits, instead of failing', async () => {
    const model = new ScriptedModel([[['finish', { success: false, result: 'The sign-in keeps spinning.' }]]]);
    const run = fakeRun({ model, policy: stuck });
    run.ctx.memory.stuckOnPage = true;
    expect(await runLoop(run.ctx, profile())).toBe('waiting_human');
    expect(run.store.finished).toBeNull();
    expect(run.questions.opened).toHaveLength(1);
    expect(run.questions.opened[0]).toMatchObject({ kind: 'other', input: 'takeover', source: 'stall' });
    expect(run.questions.opened[0]!.prompt).toMatch(/^The agent could not get past this page and was about to give up \("The sign-in keeps spinning\."\)\. Tried: .*Take over the browser/);
    expect(run.store.memory).toMatchObject({ stuckTakeovers: 1 });
    expect(run.store.memory?.stuckOnPage).toBeUndefined();
  });

  it('once per run: after the owner handed back, a second failed finish ends the run as failed', async () => {
    const model = new ScriptedModel([[['finish', { success: false, result: 'Still stuck.' }]]]);
    const run = fakeRun({ model, policy: stuck });
    run.ctx.memory.stuckOnPage = true;
    run.ctx.memory.stuckTakeovers = 1;
    expect(await runLoop(run.ctx, profile())).toBe('failed');
    expect(run.questions.opened).toEqual([]);
  });

  it('not for a run that is not stuck on a page, not after the owner said no, and not without a browser to take over', async () => {
    for (const setup of [{ stuck: false, declined: false, can: true }, { stuck: true, declined: true, can: true }, { stuck: true, declined: false, can: false }]) {
      const model = new ScriptedModel([[['finish', { success: false, result: 'Out of stock.' }]]]);
      const run = fakeRun({ model, policy: stuck });
      run.ctx.memory.stuckOnPage = setup.stuck;
      run.ctx.memory.ownerDeclined = setup.declined;
      expect(await runLoop(run.ctx, profile(setup.can))).toBe('failed');
      expect(run.questions.opened).toEqual([]);
    }
  });

  it('nobody to ask: the run finishes as failed, as before', async () => {
    const model = new ScriptedModel([[['finish', { success: false, result: 'Stuck.' }]]]);
    const run = fakeRun({ model, policy: stuck });
    run.questions.failToOpen = true;
    run.ctx.memory.stuckOnPage = true;
    expect(await runLoop(run.ctx, profile())).toBe('failed');
    expect(run.store.finished).toMatchObject({ to: 'failed', patch: { result: 'Stuck.' } });
  });

  it('a stall marks the run as stuck on a page', async () => {
    const model = new ScriptedModel([
      [['echo', { text: 'a' }], ['echo', { text: 'a' }], ['echo', { text: 'a' }], ['echo', { text: 'a' }], ['echo', { text: 'a' }]],
      [['finish', { success: false, result: 'Stuck.' }]],
    ]);
    const run = fakeRun({ model, policy: stuck });
    const out = await runLoop(run.ctx, profile());
    expect(out).toBe('waiting_human');
    expect(run.questions.opened.at(-1)).toMatchObject({ input: 'takeover', source: 'stall' });
  });
});

describe('a run a tool ended with a typed reason (E59.11, #1317)', () => {
  /** A tool that ends the run itself, as the busy wait does when a site blocks the sign-in. */
  const blocked = defineRunnerTool({
    name: 'blocked',
    group: 'test',
    description: 'The site blocks the sign-in.',
    parameters: z.object({}),
    execute: async (ctx: Ctx) => {
      ctx.state.finished = { success: false, result: 'The sign-in at signin.att.example did not complete.', stopReason: 'site_blocked_signin', error: 'The site did not complete the sign-in.' };
      ctx.state.stop = 'finish';
      return 'ended';
    },
  });
  const profile = () => ({ ...textProfile<Ctx>([blocked as never, finish as never]), canTakeOver: () => true }) as never;

  it('closes failed with that stop reason: no escalation and no takeover, even stuck on a page with a stronger tier allowed', async () => {
    const model = new ScriptedModel([[['blocked', {}]]]);
    const run = fakeRun({ model, policy: { maxTier: 'frontier' } as never });
    run.ctx.memory.stuckOnPage = true;
    expect(await runLoop(run.ctx, profile())).toBe('failed');
    expect(run.store.finished).toMatchObject({ to: 'failed', patch: { stopReason: 'site_blocked_signin', error: 'The site did not complete the sign-in.', result: 'The sign-in at signin.att.example did not complete.' } });
    expect(run.questions.opened).toEqual([]);
    expect(model.requests).toHaveLength(1);
  });

  it("a stuck takeover never quotes the model's words when they claim a step the run did not take", async () => {
    const model = new ScriptedModel([[['finish', { success: false, result: 'I reloaded the page and tried again; it still spins.' }]]]);
    const run = fakeRun({ model, policy: { maxTier: 'standard' } as never });
    run.ctx.memory.stuckOnPage = true;
    expect(await runLoop(run.ctx, ({ ...textProfile<Ctx>([echo as never, finish as never]), canTakeOver: () => true }) as never)).toBe('waiting_human');
    expect(run.questions.opened[0]!.prompt).toMatch(/^The agent could not get past this page and was about to give up\. Tried: /);
    expect(run.questions.opened[0]!.prompt).not.toMatch(/reloaded/);
  });
});

describe('checkpoints and crash recovery', () => {
  it('saves the memory and the chunk usage, and says so when another job holds the run', async () => {
    const run = fakeRun({ memory: { log: ['1. echo → ok'], chunks: 2 } });
    await run.ctx.checkpoint();
    expect(run.store.memory).toMatchObject({ chunks: 2, log: ['1. echo → ok'] });
    run.store.lost = true;
    await expect(run.ctx.checkpoint()).rejects.toBeInstanceOf(LeaseLost);
  });

  it('finds a step left in intent by a crash, marks it unknown and tells the model not to repeat it', async () => {
    const run = fakeRun({ memory: { log: ['1. navigate → ok'], chunks: 1, lastSeq: 1, confirmedTarget: { category: 'payment', label: 'Pay now', host: 'shop.example.test' } } });
    run.store.seed({ seq: 1, kind: 'action', action: 'navigate', args: {}, summary: 'at https://shop.example.test/' });
    run.store.seed({ seq: 2, kind: 'action', action: 'click', phase: 'intent', ok: true, summary: "about to press 'Pay now'", args: { selector: '#pay', what: "press 'Pay now'", gate: { category: 'payment', label: 'Pay now', host: 'shop.example.test' } } });
    const done = await reconcileSteps(run.store, { memory: run.ctx.memory, stepCount: 1, interrupted: true });
    expect(done).toMatchObject({ appended: 1, recovered: true, unknown: [{ seq: 2, what: "press 'Pay now'", category: 'payment' }] });
    expect(run.store.rows()[1]).toMatchObject({ seq: 2, phase: 'unknown', ok: false });
    const memory = run.ctx.memory;
    expect(memory.log.join('\n')).toContain('2. click {"selector":"#pay"} → UNKNOWN: the job stopped before the result was recorded');
    expect(memory.log.join('\n')).toContain('Step 2 (press \'Pay now\') may or may not have happened. Do not repeat it.');
    // The approval was for the step that may have happened: it is spent, and the next job asks again.
    expect(memory.confirmedTarget).toBeNull();
    expect(memory.unknownSteps).toMatchObject([{ seq: 2, category: 'payment' }]);
    expect(memory.lastSeq).toBe(2);
  });
});
