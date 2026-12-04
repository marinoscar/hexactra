// The one wrapper around every tool execution (E38.5). Nothing the model calls reaches a tool except through here, so "nothing bypasses
// Stop, the gates or the trace" is a property of this function and its test, not a convention.
//
// The life of one call, in this order (1b only when the policy lets one reply carry several actions, E54.1):
//   1. Stop, then Pause (E38.1, E38.2): a call chosen before the owner pressed it is not carried out and nothing is recorded.
//   2. The trace span (E38.4) opens: everything below is inside it.
//   3. The gates the tool names (site, risk) decide from facts the server read itself. A refusal is recorded as a failed step.
//   4. A commit-class tool (`commits: true`) runs marked as one: the first action it sends is intent-recorded before it goes (E38.3).
//   5. The tool runs through the context and returns the text the model reads. Recording the step, feeding the stall detector, the
//      budget and the activity are the context's services (`ctx.record`, `ctx.setActivity`), applied once per step whoever calls them.
//   6. An observer, when the host binds one (E46.5, the Knowledge Graph's capture), sees the call after it returned. Without one nothing
//      changes; with one the call, its result and its steps are the same.
import type { GatePipeline } from './gate-pipeline';
import { runAsCommit } from './intent';
import { planGate } from './plan';
import type { ModelTool, ObservedStep, ToolCallMeta } from './ports';
import type { AnyContext } from './run-context';
import type { ToolRegistry } from './registry';
import type { RunnerTool, ToolRunner } from './tool-def';
import { toolFamilyOf } from './tool-family-of';
import { PAUSED_TEXT, STOPPED_TEXT } from './types';

export async function executeTool<C extends AnyContext>(ctx: C, tool: RunnerTool<C>, args: unknown, pipeline: GatePipeline<C>): Promise<string> {
  const { control } = ctx.ports;
  // 1. Stop, then Pause.
  if (control.requested) {
    ctx.state.stop = 'cancel';
    return STOPPED_TEXT;
  }
  if (control.pauseRequested) {
    ctx.state.stop ??= 'owner_pause';
    return PAUSED_TEXT;
  }
  // 1a. The run plan's checks (E60.1): a success finish with open items, or a tool before the plan a task on planning `always` asks for.
  const planRefusal = await planGate(ctx, tool, args);
  if (planRefusal !== null) return planRefusal;
  // 1b. Several actions in one reply (E54.1): only when the policy allows more than one; otherwise nothing here runs.
  const perReply = ctx.ports.policy.policy.actionsPerReply ?? 1;
  if (perReply > 1) return inReply(ctx, tool, args, perReply, () => traced(ctx, tool, args, pipeline));
  return traced(ctx, tool, args, pipeline);
}

/** The text a call reads when the rest of its reply is not run. */
export function notRunText(reason: string): string {
  return `Not run: ${reason}, so the rest of this reply was skipped. Look at the results above, then send the next action.`;
}

/**
 * One action of a reply that may carry several (E54.1, #1082): it runs only while the reply may go on, and it ends the reply when it may have
 * changed the page (any tool not marked `batch: 'fill'`), failed, or stopped the chunk (a question to a person, a look, finish, Stop). A call
 * that is not run records nothing and reaches no gate or tool, as a call chosen before Stop.
 */
async function inReply<C extends AnyContext>(ctx: C, tool: RunnerTool<C>, args: unknown, perReply: number, run: () => Promise<string>): Promise<string> {
  const reply = (ctx.state.reply ??= { calls: 0, ended: null });
  if (reply.ended) return notRunText(reply.ended);
  if (reply.calls >= perReply) return notRunText(`one reply runs at most ${perReply} actions`);
  reply.calls += 1;
  let failed = false;
  const record = ctx.record;
  ctx.record = (kind, action, recArgs, ok, ...rest) => {
    if (!ok) failed = true;
    return record(kind, action, recArgs, ok, ...rest);
  };
  let text: string;
  try {
    text = await run();
  } finally {
    ctx.record = record;
  }
  if (failed) reply.ended = `${tool.name} did not work`;
  else if (ctx.state.stop) reply.ended = `${tool.name} ended this turn`;
  else if (!isFill(tool, args)) reply.ended = `${tool.name} may have changed the page`;
  return text;
}

/** Whether a call leaves the page where it is (`batch`); a check that throws counts as not. */
function isFill<C extends AnyContext>(tool: RunnerTool<C>, args: unknown): boolean {
  if (tool.batch === 'fill') return true;
  if (typeof tool.batch !== 'function') return false;
  try {
    return tool.batch(args as never) === true;
  } catch {
    return false;
  }
}

/** Steps 2 to 6: the trace span, the observer, the gates and the tool. */
async function traced<C extends AnyContext>(ctx: C, tool: RunnerTool<C>, args: unknown, pipeline: GatePipeline<C>): Promise<string> {
  const { telemetry } = ctx.ports;
  const meta: ToolCallMeta = { family: toolFamilyOf(tool) };
  // A tool that only runs other tools (E58.27): the observer sees each of those calls, not this one.
  // A bookkeeping tool (E59.16, `notes`): its text is the run's own and is never captured.
  const observer = tool.runsTools || tool.bookkeeping ? undefined : ctx.ports.observer;
  if (!observer) return telemetry.toolCall(tool.name, () => runGated(ctx, tool, args, pipeline, meta), meta);
  // 6. An observer (E46.5) sees the call after it returned. It never changes the result: a throw is caught and counted.
  return telemetry.toolCall(tool.name, async () => {
    const startedAt = Date.now();
    const steps: ObservedStep[] = [];
    const record = ctx.record;
    ctx.record = (kind, action, recArgs, ok, summary, started, reasoning, extra, intentSeq) => {
      steps.push({ ok, url: extra?.url ?? null, ...(extra?.contentHash ? { contentHash: extra.contentHash } : {}) });
      return record(kind, action, recArgs, ok, summary, started, reasoning, extra, intentSeq);
    };
    const facts = { outcome: 'ran' as 'ran' | 'refused' | 'asked' };
    try {
      await observer.beforeToolCall?.({ tool: tool.name, family: meta.family, args });
    } catch {
      ctx.state.observerErrors = (ctx.state.observerErrors ?? 0) + 1;
    }
    let text: string;
    try {
      text = await runGated(ctx, tool, args, pipeline, meta, facts);
    } finally {
      ctx.record = record;
    }
    try {
      const last = steps[steps.length - 1];
      await observer.toolCall({ seq: ctx.state.seq, tool: tool.name, family: meta.family, commits: tool.commits === true, args, resultText: text, ok: last ? last.ok : facts.outcome === 'ran', outcome: facts.outcome, steps, startedAt, durationMs: Date.now() - startedAt });
    } catch {
      ctx.state.observerErrors = (ctx.state.observerErrors ?? 0) + 1;
    }
    return text;
  }, meta);
}

/** Steps 3 to 5: the gates, then the tool. */
async function runGated<C extends AnyContext>(ctx: C, tool: RunnerTool<C>, args: unknown, pipeline: GatePipeline<C>, meta: ToolCallMeta, facts?: { outcome: 'ran' | 'refused' | 'asked' }): Promise<string> {
  // 3. The gates.
  const verdict = await pipeline.run(ctx, tool, args);
  if (verdict.kind === 'refuse') {
    meta.outcome = 'refused';
    if (facts) facts.outcome = 'refused';
    if (verdict.step) await ctx.record('action', verdict.step.action, verdict.step.args, false, verdict.step.summary, Date.now(), verdict.step.reasoning);
    return verdict.text;
  }
  if (verdict.kind === 'ask') {
    if (facts) facts.outcome = 'asked';
    return (await ctx.askPerson(verdict.question, Date.now())) ? verdict.text : 'Could not reach a person right now.';
  }
  // 4 and 5. The tool.
  const run = () => tool.execute(ctx, args, verdict.decision);
  return tool.commits ? runAsCommit(run) : run();
}

/**
 * The run's tools by name for a tool that runs others (E58.27): a tool this run is not offered, or arguments its schema refuses, are answered
 * without running anything; a call goes through `executeTool` (Stop and Pause first, the gates, intent recording, the span), and the answer
 * carries what the run's own records say: a failed step, an intent, the turn ended.
 */
export function toolRunner<C extends AnyContext>(ctx: C, registry: ToolRegistry<C>, pipeline: GatePipeline<C>): ToolRunner {
  const find = (name: string) => registry.list(ctx).find((t) => t.name === name && !t.runsTools) ?? null;
  const parse = (tool: RunnerTool<C>, args: unknown) => (tool.parameters as { safeParse(v: unknown): { success: boolean; data?: unknown; error?: { issues: { path: PropertyKey[]; message: string }[] } } }).safeParse(args);
  return {
    check: (name, args) => {
      const tool = find(name);
      if (!tool) return `${name} is not a tool of this run`;
      const parsed = parse(tool, args);
      return parsed.success ? null : `the arguments for ${name} do not fit it (${(parsed.error?.issues ?? []).map((i) => `${i.path.map(String).join('.') || 'args'}: ${i.message}`).join('; ')})`;
    },
    run: async (name, args) => {
      const tool = find(name);
      const parsed = tool ? parse(tool, args) : null;
      if (!tool || !parsed?.success) return { text: `Not run: ${name} is not a tool of this run, or its arguments do not fit it.`, failed: true, fill: false, intent: false, gatedIntent: false, ended: false };
      const out = { failed: false, intent: false, gatedIntent: false };
      const record = ctx.record;
      const openIntent = ctx.openIntent;
      ctx.record = (kind, action, recArgs, ok, ...rest) => {
        if (!ok && kind === 'action') out.failed = true;
        return record(kind, action, recArgs, ok, ...rest);
      };
      ctx.openIntent = (action, intentArgs, gate, what) => {
        out.intent = true;
        if (gate) out.gatedIntent = true;
        return openIntent(action, intentArgs, gate, what);
      };
      let text: string;
      try {
        text = await executeTool(ctx, tool, parsed.data, pipeline);
      } finally {
        ctx.record = record;
        ctx.openIntent = openIntent;
      }
      const { state } = ctx;
      const ended = Boolean(state.stop || state.finished || state.handoffId || state.handoffAsk || ctx.ports.control.requested || ctx.ports.control.pauseRequested);
      return { text, ...out, fill: isFill(tool, parsed.data), ended };
    },
  };
}

/** The tools of this round as the model port takes them: each call goes through `executeTool`. */
export function offerTools<C extends AnyContext>(ctx: C, registry: ToolRegistry<C>, pipeline: GatePipeline<C>): ModelTool[] {
  const tools = registry.list(ctx);
  // E58.27: a tool that runs others reaches them here; bound only when the run offers one, so nothing changes for a run without it.
  if (tools.some((t) => t.runsTools)) ctx.tools = toolRunner(ctx, registry, pipeline);
  ctx.ports.telemetry.familiesOffered?.([...new Set(tools.map(toolFamilyOf))].sort());
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parametersFor ? tool.parametersFor(ctx) : tool.parameters,
    ...(tool.strict === false ? { strict: false } : {}),
    execute: (args: never) => executeTool(ctx, tool, args, pipeline),
  }));
}
