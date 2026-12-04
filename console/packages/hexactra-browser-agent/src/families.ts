// The families of the browser toolset (E41.2, #699): the browser and the desktop, each with what it is for and its own how-to. The how-to
// is emitted only when the family is offered, so a run with no browser reads none of it. The words are the prompt: a change is a change of
// what the agent does and needs its own issue.
import type { ToolFamily } from '@marinoscar/hexactra-agent';

/** How the agent sees a page (moved unchanged from the browser instructions). */
export const HOW_TO_SEE = `How to see:
- A round may start with a screenshot of the page, with interactive elements boxed and numbered, and their positions listed. Use it to understand the layout, what is visible, and what changed.
- observe_elements lists interactive elements with CSS selectors; read_text reads the page text. Use them for exact targets and content.
- page_extract reads a page or one section of it in full: it expands "see more", can load lazy content (load_more) and pages long text (offset). Use it to collect content instead of writing run_javascript.
- look takes a fresh screenshot (screen "desktop" shows the whole computer screen). It ends your turn; the next turn starts with the image.`;

/** How the agent acts on a page (moved unchanged, without the desktop bullet: the desktop is its own family). */
export const HOW_TO_ACT = `How to act (choose what works, as a person would):
- By element: click and type_text with selectors, or click_mark with a number from the screenshot.
- By position, with real mouse and keyboard events: click_at, hover_at, drag, scroll_at, type_keys, key. Use them for canvas, custom widgets, hover menus, sliders, drag and drop, and whenever a selector click does nothing.
- run_javascript runs any JavaScript in the page and returns its value: read state, fill complex forms, call the page's own functions, or get past a stubborn widget.
- Tabs: tabs, switch_tab, new_tab. navigate opens any URL.
- A list of similar items (bills, statements, orders): after you open item N, act only on controls inside item N. Scope the selector to that item, or take the control from a fresh observe_elements list: a selector copied from item 1 still acts on item 1. After each download, check that the file's name or date is the item you meant.
- Check the result of each action before the next one. If something does not work, try another way before giving up.`;

/** The last line of HOW_TO_ACT, word for word: one action per reply (the default). */
const ONE_PER_REPLY = '- Check the result of each action before the next one. If something does not work, try another way before giving up.';

/**
 * HOW_TO_ACT when the policy lets one reply carry several actions (E54.1, #1082): the last line says how. The harness enforces it (the reply
 * stops at the first action that may change the page, fails or asks a person); the words only tell the model it may.
 */
export function howToAct(actionsPerReply: number): string {
  if (actionsPerReply <= 1) return HOW_TO_ACT;
  return HOW_TO_ACT.replace(
    ONE_PER_REPLY,
    `- On a page that stays the same, send up to ${actionsPerReply} actions in one reply, in order: fill fields, read, scroll, and put the one action that can change the page (a click, a key, navigate, typing that submits) last. They stop at the first one that changes the page, fails or asks a person. Check the results before your next reply. If something does not work, try another way before giving up.`,
  );
}

/**
 * How the agent finds an element in the inspector mode (E55.4, #1108): the marks name what a person sees, so it acts on them instead of
 * guessing selectors or clicking from scripts (both failed on the owner's runs). Emitted only with the policy's `elements: 'inspector'`.
 */
export const HOW_TO_FIND = `How to find an element (the marks are named as Chrome names them):
- Act on what the marks list: click_mark with its number, or click and type_text with the selector the list gives (a selector with >>> reaches inside a web component or a frame; use it as written).
- Something you see has no mark: inspect_at on its position says what it is and gives a selector, then act on that.
- Never make up a selector from what an element might be called: one you did not read from the page usually matches nothing.
- A click in run_javascript (element.click()) is not real input, and sites can tell: use it only when a real click did nothing.`;

/** Outside the page: the desktop's own short section, the bullet the act section used to carry, word for word. */
export const OUTSIDE_THE_PAGE = `- Outside the page (native file pickers, OS dialogs, permission prompts, other windows): look at the desktop, then desktop_click, desktop_type, desktop_key, desktop_scroll, desktop_drag.`;

export const browserFamily: ToolFamily = {
  id: 'browser',
  title: 'The browser',
  whenToUse: 'A real Chrome browser signed in as the owner. Use it for anything that lives on a website and that no account or added tool covers.',
  rank: 50,
  sections: [HOW_TO_SEE, HOW_TO_ACT],
  // E54.1: the act section follows the run's policy; with one action per reply (the default) it is HOW_TO_ACT, word for word.
  // E55.4: the inspector mode adds how to find an element; without it the sections are as before, word for word.
  sectionsFor: (ctx) => [HOW_TO_SEE, howToAct(ctx.ports.policy.policy.actionsPerReply ?? 1), ...(ctx.ports.policy.policy.elements === 'inspector' ? [HOW_TO_FIND] : [])],
};

export const desktopFamily: ToolFamily = {
  id: 'desktop',
  title: 'The desktop',
  whenToUse: 'The screen, mouse and keyboard of the computer the browser runs on. Use it only for what is outside the page: native file pickers, system dialogs, permission prompts.',
  rank: 60,
  sections: [OUTSIDE_THE_PAGE],
};

/** The families of this toolset, for a host to register. */
export const browserFamilies: readonly ToolFamily[] = [browserFamily, desktopFamily];
