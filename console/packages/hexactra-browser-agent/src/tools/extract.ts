// page_extract (E60.8, #1346): read a page or one section of it, after expanding its "see more" controls and, when asked, loading its lazy
// content; the text pages at the policy's observation size. The script is ours (`../extract.ts`); it runs through `act`, so Stop and Pause
// come first and the step records the arguments only.
import { z } from 'zod';
import { defineRunnerTool } from '@marinoscar/hexactra-agent';
import { act } from '../act';
import type { BrowserContext } from '../context';

export const pageExtract = defineRunnerTool({
  name: 'page_extract',
  group: 'browser',
  family: 'browser',
  description:
    "Read the content of the page, or of one section of it, as text: it first clicks the section's \"see more\" / \"show more\" / \"…more\" controls (expand), and can scroll the page's scroll area to its end so lazily loaded entries are in the page (load_more). It returns the address, the browser's time of capture (for evidence), the section headings with a selector for each, the links if asked, and the text in parts (offset). Use it instead of writing run_javascript to read a page.",
  parameters: z.object({
    selector: z.string().max(2000).nullable().describe("The section to read: a CSS selector, such as one from this tool's section list. null: the page's main content"),
    expand: z.boolean().nullable().describe('Click the collapsed "see more" controls in the section first. null: true'),
    load_more: z.boolean().nullable().describe('Scroll the scroll area to its end first so lazily loaded entries appear, then scroll back. null: false'),
    links: z.boolean().nullable().describe('Also list the links in the section. null: false'),
    offset: z.number().int().min(0).max(400_000).nullable().describe('Where the text starts, from the previous result. null: 0'),
  }),
  execute: (ctx: BrowserContext, a) =>
    act(ctx, { type: 'page_extract', selector: a.selector, expand: a.expand !== false, load_more: a.load_more === true, links: a.links === true, offset: a.offset ?? 0 }),
});
