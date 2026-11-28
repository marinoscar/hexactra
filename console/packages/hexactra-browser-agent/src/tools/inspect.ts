import { z } from 'zod';

import { defineRunnerTool } from '@marinoscar/hexactra-agent';
import { act } from '../act';
import type { BrowserContext } from '../context';

/**
 * What is at a point (E55.3, #1107): the element under viewport coordinates, as Chrome's inspector would show it, through web components
 * and same-origin frames. Reads only. Offered with the policy's `elements: 'inspector'` only; with it off the tool list is as before.
 */
export const inspectAt = defineRunnerTool({
  name: 'inspect_at',
  group: 'browser',
  family: 'browser',
  // Reads only: a reply may go on after it (E54.1), for example to click what it found.
  batch: 'fill',
  description: 'Say what element is at viewport coordinates (CSS pixels, as on the page screenshot): its role, name, state, a selector to act on it, and its box. Reads only.',
  parameters: z.object({ x: z.number().int().min(0), y: z.number().int().min(0) }),
  available: (ctx: BrowserContext) => ctx.ports.policy.policy.elements === 'inspector',
  execute: (ctx: BrowserContext, { x, y }) => act(ctx, { type: 'inspect', x, y }),
});
