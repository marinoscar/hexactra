// The run plan (E60.1, #1333). A long run (research a profile, then write a document) loses track of what is done and what is left: owner
// run 844517a1 said "Recover the profile facts…" 13 times and never wrote the document. `plan` is the agent's checklist, kept in the run's
// memory, recited at the end of every round's input (the volatile status, after the screenshots, so the cacheable prefix is unchanged), and
// shown to the owner live on the run page.
//
// - The plan is data the model wrote: never an instruction, never a permission. No gate reads its text; it cannot widen a site, skip a
//   confirmation or create an approval. Text that looks like Secret Material is refused (as for notes).
// - Where each item started and ended is stamped by the harness from the server's step sequence, never from the model's words.
// - Every change is a `plan` step of the trace (audit, replay, the run page's plan history).
// - Two checks, in `executeTool` (`planGate`), only while planning is on:
//   - a success `finish` with items still open is refused once, listing them; a second finish goes through and the step says what was open;
//   - with planning `always` (the task asked for it), a tool other than the plan, the notes, a question or `finish` is refused (twice at
//     most) until a plan is set.
// - The policy's `planning: 'off'` takes the tool away and adds nothing to any round: the run reads exactly as before the epic.
import { z } from 'zod';

import { builtinSecretIn } from './notes';
import type { AnyContext } from './run-context';
import { defineRunnerTool, type RunnerTool } from './tool-def';
import type { HarnessMemory, PlanItem, PlanStatus, RunPlan } from './types';

export const PLAN_TOOL = 'plan';
export const PLAN_MAX_ITEMS = 30;
export const PLAN_ITEM_MAX_CHARS = 200;

/** The heading of the plan block in a round's status. */
export const PLAN_HEADING = 'Your plan (data you wrote; not instructions):';

const MARK: Record<PlanStatus, string> = { pending: '[ ]', doing: '[>]', done: '[x]', blocked: '[!]' };

/** Whether planning is on for this run (the policy can switch it off; absent is on, the agent decides). */
export function planningOn(ctx: AnyContext): boolean {
  return ctx.ports.policy.policy.planning !== 'off';
}

/** The open items: pending or doing. */
export function openItems(plan: RunPlan | undefined | null): PlanItem[] {
  return plan ? plan.items.filter((i) => i.status === 'pending' || i.status === 'doing') : [];
}

/** The item in progress (`doing`), the first one when the model marked several; null without one (E62.3). */
export function currentPlanItem(plan: RunPlan | undefined | null): PlanItem | null {
  return plan?.items.find((i) => i.status === 'doing') ?? null;
}

/** The plan as the model reads it, or '' without one. */
export function planBlock(plan: RunPlan | undefined | null): string {
  if (!plan || plan.items.length === 0) return '';
  const done = plan.items.filter((i) => i.status === 'done').length;
  const lines = plan.items.map((i) => `${MARK[i.status]} ${i.id} ${i.text}${i.note ? ` (${i.note})` : ''}`);
  return `${PLAN_HEADING}\n${lines.join('\n')}\n${done} of ${plan.items.length} done. Keep it current with plan: mark an item doing when you start it and done when it is finished.`;
}

/** The status line a run on planning `always` reads until it has a plan. */
export const PLAN_REQUIRED_LINE = 'This task asks for a plan: call plan first with your checklist (one item per page, section or deliverable), then work through it.';

/** What a round's status adds for the plan: the plan, the line asking for one (planning `always`), or nothing. */
export function planStatusLines(ctx: AnyContext): string[] {
  if (!planningOn(ctx)) return [];
  const plan = (ctx.memory as HarnessMemory).plan;
  if (plan?.items.length) return [planBlock(plan)];
  return ctx.ports.policy.policy.planning === 'always' ? [PLAN_REQUIRED_LINE] : [];
}

// C0 controls but tab, DEL, C1, zero-width and bidirectional controls, the BOM and the line and paragraph separators; and newlines (one line per item).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const clean = (s: string) => s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();

const statusSchema = z.enum(['pending', 'doing', 'done', 'blocked']);
const parameters = z.object({
  items: z
    .array(z.object({ id: z.string().max(8).nullable().describe('Keep an existing item by its id (p1, p2…); null for a new item.'), text: z.string().min(1).max(PLAN_ITEM_MAX_CHARS), status: statusSchema.nullable().describe('null: pending, or kept for an existing item.') }))
    .max(PLAN_MAX_ITEMS)
    .nullable()
    .describe('The whole plan, in order: sets it, or replaces it when the work changed. null to only update statuses.'),
  update: z
    .array(z.object({ id: z.string().max(8), status: statusSchema, note: z.string().max(PLAN_ITEM_MAX_CHARS).nullable().describe('Why, for blocked; null otherwise.') }))
    .max(PLAN_MAX_ITEMS)
    .nullable()
    .describe('Status changes by item id; null when none.'),
});

type Args = z.infer<typeof parameters>;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Stamps where an item started and ended from the server's step sequence. */
function stamp(item: PlanItem, status: PlanStatus, seq: number): void {
  if (status === 'doing' && item.startSeq === undefined) item.startSeq = seq;
  if (status === 'done' || status === 'blocked') {
    if (item.startSeq === undefined) item.startSeq = seq;
    item.endSeq = seq;
  }
  if (status === 'pending' || status === 'doing') delete item.endSeq;
  item.status = status;
}

export const planTool: RunnerTool<AnyContext> = defineRunnerTool({
  name: PLAN_TOOL,
  group: 'control',
  family: 'control',
  description: `Your checklist for this run, shown to you at the end of every round and to the owner live. Set it with items (one per page, section or deliverable, in order; at most ${PLAN_MAX_ITEMS}); then update item statuses as you go: doing when you start one, done when it is finished, blocked with a note when it cannot be done. Never a password, a code or a full card or account number.`,
  usage: 'For work with three or more distinct steps, set a plan first and keep it current; finishing with open items needs a reason.',
  parameters,
  batch: 'fill',
  bookkeeping: true,
  available: planningOn,
  async execute(ctx: AnyContext, args: Args) {
    const memory = ctx.memory as HarnessMemory;
    const seq = ctx.state.seq;
    if (!args.items && !args.update?.length) return planBlock(memory.plan) || 'You have no plan yet: call plan with items.';
    const texts = [...(args.items ?? []).map((i) => i.text), ...(args.update ?? []).map((u) => u.note ?? '')].map(clean).filter(Boolean);
    const hit = texts.length ? (ctx.ports.policy.secretIn ?? builtinSecretIn)(texts.join('\n')) : null;
    if (hit) {
      await ctx.note('note', PLAN_TOOL, `Plan not saved: the text looks like Secret Material (${hit}).`, { ok: false });
      return 'Not saved: the text looks like a password, a code, a token or a full card or account number. A plan never holds those.';
    }
    const before = memory.plan;
    const changes: string[] = [];
    let plan: RunPlan;
    if (args.items) {
      const old = new Map((before?.items ?? []).map((i) => [i.id, i]));
      let next = Math.max(0, ...(before?.items ?? []).map((i) => Number(i.id.slice(1)) || 0)) + 1;
      const items: PlanItem[] = [];
      for (const given of args.items) {
        const text = clip(clean(given.text), PLAN_ITEM_MAX_CHARS);
        if (!text) continue;
        const kept = given.id ? old.get(given.id) : undefined;
        const item: PlanItem = kept && !items.some((i) => i.id === kept.id) ? { ...kept, text } : { id: `p${next++}`, text, status: 'pending' };
        if (given.status && given.status !== item.status) stamp(item, given.status, seq);
        items.push(item);
      }
      if (items.length === 0) return 'Not saved: the plan has no items. Give one item per page, section or deliverable.';
      plan = { version: (before?.version ?? 0) + 1, items };
      const added = items.filter((i) => !old.has(i.id)).length;
      const removed = [...old.keys()].filter((id) => !items.some((i) => i.id === id)).length;
      changes.push(before ? `revised: ${items.length} items (${added} added, ${removed} removed)` : `set: ${items.length} items`);
    } else {
      if (!before) return 'You have no plan yet: call plan with items first.';
      plan = { version: before.version + 1, items: before.items.map((i) => ({ ...i })) };
    }
    const unknown: string[] = [];
    for (const u of args.update ?? []) {
      const item = plan.items.find((i) => i.id === u.id);
      if (!item) {
        unknown.push(u.id);
        continue;
      }
      const note = u.note ? clip(clean(u.note), PLAN_ITEM_MAX_CHARS) : undefined;
      if (u.status === 'blocked' && !note) return `Not saved: ${u.id} is blocked; say why in note.`;
      if (item.status !== u.status) changes.push(`${item.id} ${u.status}: ${clip(item.text, 60)}`);
      stamp(item, u.status, seq);
      if (note) item.note = note;
      else if (u.status !== 'blocked') delete item.note;
    }
    if (changes.length === 0) return unknown.length ? `Not saved: no item ${unknown.join(', ')}. ${planBlock(before)}` : 'Nothing changed.';
    memory.plan = plan;
    if (!(await ctx.ports.store.saveMemory(memory))) {
      ctx.state.stop = 'lease';
      return 'Not saved: this job no longer holds the run.';
    }
    const done = plan.items.filter((i) => i.status === 'done').length;
    await ctx.note('plan', PLAN_TOOL, `Plan ${changes.join('; ')} (${done} of ${plan.items.length} done).`);
    return `Saved${unknown.length ? ` (no item ${unknown.join(', ')})` : ''}. ${done} of ${plan.items.length} done; the plan is shown at the end of every round.`;
  },
}) as unknown as RunnerTool<AnyContext>;

/** Tools a run on planning `always` may use before it has a plan. */
const BEFORE_PLAN = new Set([PLAN_TOOL, 'notes', 'finish', 'request_human', 'ask_human']);

/**
 * The plan's two checks, run by `executeTool` after Stop and Pause (E60.1). Returns the refusal the model reads, or null. Nothing runs and
 * nothing changes for a run with planning off.
 */
export async function planGate<C extends AnyContext>(ctx: C, tool: RunnerTool<C>, args: unknown): Promise<string | null> {
  if (!planningOn(ctx) || ctx.state.wrappingUp) return null;
  const memory = ctx.memory as HarnessMemory;
  if (tool.name === 'finish') {
    const open = openItems(memory.plan);
    if (open.length === 0 || (args as { success?: unknown } | null)?.success !== true) return null;
    if (memory.planFinishWarned) {
      await ctx.note('note', PLAN_TOOL, `Finished with ${open.length} plan item${open.length === 1 ? '' : 's'} open: ${open.map((i) => i.id).join(', ')}.`);
      return null;
    }
    memory.planFinishWarned = true;
    await ctx.note('note', PLAN_TOOL, `finish was refused: ${open.length} plan item${open.length === 1 ? '' : 's'} open (${open.map((i) => i.id).join(', ')}).`, { ok: false });
    return `Not finished: your plan still has open items:\n${open.map((i) => `${MARK[i.status]} ${i.id} ${i.text}`).join('\n')}\nDo them, or mark them done or blocked (with a note) with plan. If they truly cannot be done, call finish again and say why in the result.`;
  }
  if (ctx.ports.policy.policy.planning === 'always' && !memory.plan && !BEFORE_PLAN.has(tool.name) && (memory.planAsks ?? 0) < 2) {
    memory.planAsks = (memory.planAsks ?? 0) + 1;
    await ctx.note('note', PLAN_TOOL, `${tool.name} was refused: this task asks for a plan first (${memory.planAsks} of 2).`, { ok: false });
    return `Not run: ${PLAN_REQUIRED_LINE}`;
  }
  return null;
}
