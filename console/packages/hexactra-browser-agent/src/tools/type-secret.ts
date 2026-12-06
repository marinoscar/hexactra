import { z } from 'zod';

import { actionTarget, defineRunnerTool, LEASE_LOST_TEXT, inCommitTool } from '@marinoscar/hexactra-agent';
import { inputMethodNote } from '../act';
import type { BrowserContext } from '../context';
import { CODE_BOXES_REFUSED_HINT, codeBoxesNote, isCodeBoxesRefusal } from '../fill-report';

/** What the browser reports when it refused before typing anything (#1178): the fabric then keeps the secret for another try. */
export const NOTHING_TYPED = 'nothing was typed';

function nothingTyped(error: string | null | undefined): boolean {
  return typeof error === 'string' && error.includes(NOTHING_TYPED);
}

export const typeHandoffSecret = defineRunnerTool({
  name: 'type_handoff_secret',
  group: 'human',
  family: 'browser',
  // Typing a secret can submit a payment or a sign-in: it is intent-recorded before the fabric types it (E38.3).
  commits: true,
  description:
    'Type the secret (code or password) the person gave through request_human into an input. You never see the value. ' +
    'For a code split across several one-character boxes, pass the first box: every box is filled and the result says how many. ' +
    'For a sensitive task value shown in the goal as [provided: <name>], pass that name as parameter; otherwise null.',
  // Every property is required and the optional one is nullable: OpenAI's strict function calling refuses an optional property (#675).
  parameters: z.object({ selector: z.string().max(2000), submit: z.boolean(), parameter: z.string().max(80).nullable() }),
  execute: async (ctx: BrowserContext, { selector, submit, parameter }) => {
    const started = Date.now();
    const { memory, state } = ctx;
    let handoffId: string;
    if (parameter) {
      // A sensitive task parameter (#552): its own secret, matched by key or label.
      const sens = ctx.ext.sensitiveParams();
      const norm = (v: string) => v.trim().toLowerCase().replace(/[\s_-]+/g, '_');
      const key = sens.find((p) => norm(p.key) === norm(parameter) || norm(p.label) === norm(parameter))?.key;
      const id = key ? memory.paramSecrets?.[key] : undefined;
      if (!key || !id) return `No value is available for "${parameter}".`;
      handoffId = id;
    } else {
      if (!memory.secretHandoffId) return 'No secret is available: call request_human with input "secret" first.';
      handoffId = memory.secretHandoffId;
      memory.secretHandoffId = null;
    }
    if (state.stop === 'lease' || !(await ctx.ports.store.holdsRun())) {
      state.stop = 'lease';
      return LEASE_LOST_TEXT;
    }
    const intent = inCommitTool() ? await ctx.openIntent('type', { selector, secret: '' }, null) : null;
    if (inCommitTool() && intent === null) return LEASE_LOST_TEXT;
    await ctx.setActivity('acting', { action: { type: 'type', selector, secret: '', submit }, target: actionTarget({ selector }, ctx.ext.state.marks.values()) });
    let op;
    try {
      // The browser host types the value itself: the console never sees it.
      op = await ctx.ext.browser.typeSecret({ handoffId, selector, clear: true, submit });
    } catch {
      await ctx.record('action', 'type', { selector, secret: '' }, false, 'the secret was already used or expired', started, undefined, { secret: true }, intent);
      return 'The secret is no longer available; ask the person again if needed.';
    } finally {
      await ctx.setActivity('thinking');
    }
    const ok = op.state === 'succeeded';
    // A code split into boxes (E49.1): the fabric says how many it filled, or that the page moved on. Counts only, never the value.
    const note = ok ? codeBoxesNote(op.result) : null;
    const typed = note ? (note.startsWith('into') ? `typed the secret ${note}` : `typed the secret; ${note}`) : 'typed the secret';
    // How the secret reached the page (E61.15, #1444), on the step for the owner only, as a `type` step says it (E59.13): the fabric types
    // it as a sensitive `type` and reports the method. Never the value, and never in the model's text.
    const input = ok && op.result && typeof op.result === 'object' ? inputMethodNote('type', op.result as Record<string, unknown>) : '';
    await ctx.record('action', 'type', { selector, submit }, ok, ok ? (input ? `${typed} ${input}` : typed) : (op.error ?? op.state), started, undefined, { secret: true }, intent);
    // The owner's own sign-in was typed (E37.4b): the host remembers which one, so it can be offered for saving.
    if (ok && !parameter) await ctx.ext.hooks.secretTyped?.({ handoffId });
    if (ok) return `${typed.charAt(0).toUpperCase()}${typed.slice(1)}.`;
    // The browser typed nothing (no field matched yet: a two-step sign-in's password page): the fabric gave the secret back to its
    // handoff (#1178), so it is kept for the right field instead of asking the owner again.
    if (!parameter && nothingTyped(op.error)) {
      memory.secretHandoffId = handoffId;
      return `Failed: ${op.error}. The secret is still available: when the right field is on the page, call type_handoff_secret again with its selector. Do not ask the person again.`;
    }
    return isCodeBoxesRefusal(op.error) ? `Failed: ${op.error}. ${CODE_BOXES_REFUSED_HINT}` : `Failed: ${op.error ?? op.state}`;
  },
});
