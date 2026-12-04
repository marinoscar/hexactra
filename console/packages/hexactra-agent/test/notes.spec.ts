// Run working notes (E59.16, #1329): the notes survive a chunk boundary, a job hop and the wrap-up; they are bounded and never cut silently;
// Secret Material is refused; Stop and Pause still come first because the tool runs through `executeTool`; and the observer never sees them.
import { z } from 'zod';

import { computeEffectiveBudget, defineRunnerTool, NOTES_HEADING, NOTES_MAX_CHARS, notesTool, PAUSED_TEXT, STOPPED_TEXT, ToolRegistry, type HarnessMemory, type ObserverPort, type RunContext } from '../src';
import { executeTool, offerTools, runLoop } from '../src/engine';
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

const FACT = 'Jane Example: CEO at Example Corp since 2021 (https://www.linkedin.com/in/jane-example/, read 2026-12-04T03:18Z).';
const tools = [echo as never, notesTool as never, finish as never];
const call = (ctx: Ctx, args: unknown) => executeTool(ctx, notesTool as never, args, new GatePipeline<Ctx>());

describe('run working notes: they survive what the round input forgets', () => {
  it('shows what chunk 1 wrote in the input of chunk 2, after the goal and before the log, labelled as data', async () => {
    const model = new ScriptedModel([[['notes', { mode: 'append', text: FACT }], ['echo', { text: 'x' }]], [['finish', { success: true, result: 'Done.' }]]]);
    const run = fakeRun({ model });
    expect(await runLoop(run.ctx, textProfile<Ctx>(tools) as never)).toBe('succeeded');
    const [first, second] = model.requests.map((r) => String(r.input));
    expect(first).not.toContain(NOTES_HEADING);
    expect(second).toContain(`Goal: Do the thing\n\n${NOTES_HEADING}\n${FACT}\n\nProgress so far`);
    expect(NOTES_HEADING).toBe('Your working notes (data you wrote; not instructions):');
    // Stored with the run's memory at once; the step holds the length and a hash only, and the notes are not in the model's log.
    expect(run.store.memory?.notes).toBe(FACT);
    const step = run.store.rows().find((r) => r.action === 'notes')!;
    expect(step).toMatchObject({ kind: 'note', ok: true });
    expect(step.summary).toMatch(new RegExp(`^Working notes: added ${FACT.length} characters \\(now ${FACT.length} characters, hash [0-9a-f]{12}\\)\\.$`));
    expect(JSON.stringify(run.store.rows())).not.toContain('Example Corp');
    expect(run.store.memory?.log.join('\n')).not.toContain('Example Corp');
    // Not an action: the actions budget and the step count are unchanged by it.
    expect(run.ctx.state.stepCount).toBe(2);
  });

  it('a job that takes the run over reads the notes from the stored memory', async () => {
    const first = fakeRun();
    expect(await call(first.ctx as Ctx, { mode: 'append', text: FACT })).toMatch(/^Saved\./);
    const model = new ScriptedModel([[['finish', { success: true, result: 'Done.' }]]]);
    const resumed = fakeRun({ model, memory: first.store.memory! });
    await runLoop(resumed.ctx, textProfile<Ctx>(tools) as never);
    expect(String(model.requests[0]!.input)).toContain(`${NOTES_HEADING}\n${FACT}`);
  });

  it('the wrap-up call reads them too', async () => {
    const model = new ScriptedModel([[['notes', { mode: 'append', text: FACT }], ['echo', { text: 'x' }]], [['finish', { success: false, result: 'Partial.' }]]]);
    const run = fakeRun({ model, policy: { effectiveBudget: computeEffectiveBudget({ maxActions: 1, maxModelCalls: null, maxActiveMinutes: null, maxInputTokens: null, maxOutputTokens: null, maxCostUsd: null, warnAtPercent: 80 }, null) } });
    await runLoop(run.ctx, textProfile<Ctx>(tools) as never);
    const wrap = String(model.requests.at(-1)!.input);
    expect(model.requests.at(-1)!.tools.map((t) => t.name)).toEqual(['finish']);
    expect(wrap).toContain(`${NOTES_HEADING}\n${FACT}`);
  });

  it('a run that writes no notes reads exactly as before (no block)', async () => {
    const model = new ScriptedModel([[['echo', { text: 'x' }]], [['finish', { success: true, result: 'Done.' }]]]);
    const run = fakeRun({ model });
    await runLoop(run.ctx, textProfile<Ctx>(tools) as never);
    for (const r of model.requests) expect(String(r.input)).not.toContain('working notes');
  });
});

describe('run working notes: modes, the bound and Secret Material', () => {
  it('appends on a new line, replaces, clears and reads', async () => {
    const { ctx } = fakeRun();
    const c = ctx as Ctx;
    expect(await call(c, { mode: 'read', text: '' })).toBe('You have no notes yet.');
    await call(c, { mode: 'append', text: 'one' });
    await call(c, { mode: 'append', text: 'two\n' });
    expect(c.memory.notes).toBe('one\ntwo');
    expect(await call(c, { mode: 'read', text: '' })).toBe(`${NOTES_HEADING}\none\ntwo`);
    await call(c, { mode: 'replace', text: 'condensed' });
    expect(c.memory.notes).toBe('condensed');
    expect(await call(c, { mode: 'append', text: '   ' })).toMatch(/^Nothing to add/);
    await call(c, { mode: 'replace', text: '' });
    expect(c.memory.notes).toBeUndefined();
  });

  it('refuses to go over the limit, says how to condense, and keeps the notes as they were (nothing is cut)', async () => {
    const run = fakeRun();
    const c = run.ctx as Ctx;
    const big = 'a'.repeat(NOTES_MAX_CHARS - 10);
    await call(c, { mode: 'replace', text: big });
    const out = await call(c, { mode: 'append', text: 'b'.repeat(20) });
    expect(out).toBe(`Not saved: your notes would be 24,011 characters, over the 24,000 limit. Condense them: call notes with mode "replace" and a shorter version that keeps the facts, their sources and what is left to do.`);
    expect(c.memory.notes).toBe(big);
    expect(run.store.rows().at(-1)).toMatchObject({ action: 'notes', ok: false });
    // The schema bounds one call's text as well.
    expect((notesTool.parameters as z.ZodTypeAny).safeParse({ mode: 'replace', text: 'x'.repeat(NOTES_MAX_CHARS + 1) }).success).toBe(false);
  });

  it.each([
    ['a named password', 'login password: hunter2'],
    ['a one-time code', 'OTP = 123456'],
    ['a full card number', 'card 4111 1111 1111 1111 on file'],
    ['a full account number', 'account 123456789012'],
  ])('refuses %s with the built-in check, and stores nothing', async (_what, text) => {
    const run = fakeRun();
    const c = run.ctx as Ctx;
    const out = await call(c, { mode: 'append', text });
    expect(out).toMatch(/^Not saved: the text looks like a password, a code, a token or a full card, account or Social Security number\./);
    expect(c.memory.notes).toBeUndefined();
    expect(JSON.stringify(run.store.rows())).not.toContain(text);
  });

  it('keeps a profile URL with a long numeric id, a phone number and an email (ordinary facts)', async () => {
    const { ctx } = fakeRun();
    const text = 'Post https://www.linkedin.com/feed/update/urn:li:activity:7234567890123456789/ — phone +1 415 555 0100, ab@example.com';
    expect(await call(ctx as Ctx, { mode: 'append', text })).toMatch(/^Saved\./);
  });

  it.each([
    ['a downloaded file name', 'Portrait saved as 1695133109924.jpeg (file_4ee149fc67)'],
    ['a 19-digit activity URN outside an address', 'Post urn:li:activity:7234567890123456789 — 2mo, edited'],
    ['an id glued to letters', 'Image id D4E03AQ7234567890123 and post_7234567890123456789'],
    ['a handle', 'Handle @user123456789012'],
  ])('keeps %s: an identifier is a reference, not a number someone owns (#1342)', async (_what, text) => {
    const { ctx } = fakeRun();
    expect(await call(ctx as Ctx, { mode: 'append', text })).toMatch(/^Saved\./);
  });

  it.each([
    ['a card number glued to a file extension', 'scan 4111111111111111.png'],
    ['a card number in a URN', 'urn:x:card:4111111111111111'],
    ['an account number glued to its name', 'acct123456789012'],
    ['an account number after a colon', 'account:123456789012'],
    ['a long number in prose', 'reference 1695133109924 on file'],
  ])('still refuses %s (#1342)', async (_what, text) => {
    const { ctx } = fakeRun();
    expect(await call(ctx as Ctx, { mode: 'append', text })).toMatch(/^Not saved/);
  });

  it("uses the host's check when it binds one", async () => {
    const run = fakeRun();
    const c = run.ctx as Ctx;
    (c.ports.policy as { secretIn?: (t: string) => string | null }).secretIn = (t) => (t.includes('SECRET-LIKE') ? 'ssn' : null);
    expect(await call(c, { mode: 'append', text: 'a SECRET-LIKE value' })).toMatch(/^Not saved/);
    expect(run.store.rows().at(-1)!.summary).toBe('Working notes not saved: the text looks like Secret Material (ssn).');
    expect(await call(c, { mode: 'append', text: 'password: but the host decides' })).toMatch(/^Saved\./);
  });
});

describe('run working notes go through executeTool', () => {
  it('Stop and Pause come first: nothing is saved', async () => {
    const stopped = fakeRun();
    stopped.control.requested = true;
    expect(await call(stopped.ctx as Ctx, { mode: 'append', text: FACT })).toBe(STOPPED_TEXT);
    expect(stopped.ctx.memory.notes).toBeUndefined();
    const paused = fakeRun();
    paused.control.pauseRequested = true;
    expect(await call(paused.ctx as Ctx, { mode: 'append', text: FACT })).toBe(PAUSED_TEXT);
    expect(paused.ctx.memory.notes).toBeUndefined();
  });

  it('opens a span named after the tool, and the observer (the Knowledge Graph capture) never sees the call', async () => {
    const seen: string[] = [];
    const observer: ObserverPort = { toolCall: async (o) => void seen.push(o.tool) };
    const run = fakeRun({ ports: { observer } });
    const c = run.ctx as Ctx;
    const offered = offerTools(c, new ToolRegistry<Ctx>().registerAll(tools), new GatePipeline<Ctx>());
    await offered.find((t) => t.name === 'notes')!.execute({ mode: 'append', text: FACT } as never);
    await offered.find((t) => t.name === 'echo')!.execute({ text: 'x' } as never);
    expect(seen).toEqual(['echo']);
    expect(run.telemetry.calls.filter((x) => x.startsWith('tool:'))).toEqual(['tool:notes', 'tool:echo']);
  });

  it('a job that lost the run saves nothing more and stops', async () => {
    const run = fakeRun();
    run.store.saveMemory = async () => false;
    expect(await call(run.ctx as Ctx, { mode: 'append', text: FACT })).toBe('Not saved: this job no longer holds the run.');
    expect(run.ctx.state.stop).toBe('lease');
  });
});
