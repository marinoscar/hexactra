// How a round is shown to the model (#366): the screen, as a person would see it, and the text that goes with it.
import { clip, digest, NO_OBSERVATION, stableDigest, type Observation } from '@marinoscar/hexactra-agent';
import type { BrowserContext } from './context';
import { pageDigest } from './page';
import { shotHash } from './context-settings';
import type { MarkCoverageDelta, RoundStateView } from '@marinoscar/hexactra-agent/ports';
import { describeView, MAX_MARKS_LISTED, roundInput, type ScreenMark, type ScreenView } from './vision';

/** The line a round without a new picture adds to the log (E54.3): the page is the one of the last screenshot. */
export const UNCHANGED_NOTE = '(No new screenshot this round: the page has not changed since the last one. Use look to see it again.)';

/** The notes a run carries when its model takes no images: they name the tools to use instead. */
export const VISION_NOTES = {
  byTier: '(Screenshots are off: the model of this tier does not accept images. Use observe_elements and read_text.)',
  refused: '(Screenshots are off: this model does not accept images. Use observe_elements and read_text.)',
};

/**
 * Takes the screenshot a round starts with, when the model can see it: the page with its numbered elements, or the whole desktop
 * after `look`. A saved detail on screen is covered in the picture and its mark's label is masked (E37.6). A failure is a line in the
 * log, never an error: the round goes on without the picture.
 */
export async function observeRound(ctx: BrowserContext): Promise<Observation> {
  const { memory, ext } = ctx;
  if (memory.visionOff || !ext.shotWindow.enabled) return NO_OBSERVATION;
  // No browser yet (E39.7): a round with only connection tools looks at nothing, and never opens a browser by looking.
  if (ext.browser.hasSession && !ext.browser.hasSession()) return NO_OBSERVATION;
  await ctx.setActivity('looking');
  const screen = memory.look ?? 'page';
  const asked = memory.look !== null && memory.look !== undefined;
  memory.look = null;
  // E54.3: with `on_change`, a page that has not changed since the last picture gets no new one (the model asked to look: always).
  const onChange = ctx.ports.policy.policy.screenshotWhen === 'on_change' && screen === 'page';
  const before = onChange ? await pageDigest(ctx) : null;
  if (onChange && !asked && before !== null && before === ext.state.shotDigest && ext.state.shotPage) {
    memory.log.push(UNCHANGED_NOTE);
    return { images: [], page: ext.state.shotPage, url: ext.state.shotPage.url };
  }
  try {
    // A desktop picture cannot be covered: with a saved detail on the page it is not taken.
    if (screen === 'desktop' && (await ext.masking.anyCoverable())) throw new Error('a saved detail is on the page, and the desktop picture would show it: use the page screenshot');
    const view = await ext.masking.covered(async (covered) => {
      // E55.1: the inspector marks only with `context.elements: 'inspector'`; otherwise the call is as before.
      const v = screen === 'page' && ctx.ports.policy.policy.elements === 'inspector' ? await ext.browser.capture(screen, { deep: true }) : await ext.browser.capture(screen);
      if (screen !== 'page' || covered.length === 0) return v;
      return ext.masking.maskView(v, covered);
    });
    if (screen === 'page') ext.state.marks = new Map(view.marks.map((m) => [m.n, m]));
    // E55.5: what the marks covered, counted per run (both modes; counts only). Never fails the round.
    if (screen === 'page' && ctx.ports.store.addMarkCoverage) await ctx.ports.store.addMarkCoverage(coverageOf(view)).catch(() => undefined);
    ext.state.view = view;
    const images = ext.shotWindow.push(view);
    memory.shots = ext.shotWindow.hashes;
    // The page as the stall detector sees it: a digest of what is on it, never the image (#405).
    // `stable` leaves out positions and clock times (E52.2), so going round in a circle reads as the same pages.
    const page =
      screen === 'page'
        ? { url: view.url, title: view.title, view: view.marks.length ? digest(JSON.stringify(view.marks.map((m) => [m.selector, m.text, m.x, m.y, m.w, m.h]))) : shotHash(view.dataUrl), stable: stableDigest(view.marks) }
        : null;
    if (onChange) {
      ext.state.shotDigest = before;
      ext.state.shotPage = page;
    }
    return { images, page, url: view.url };
  } catch (e) {
    memory.log.push(`(No ${screen} screenshot this round: ${clip(e instanceof Error ? e.message : String(e), 200)})`);
    return NO_OBSERVATION;
  }
}

/** One screenshot's mark coverage (E55.5, #1109), from its marks and, for the inspector marks, the extension's own counts. */
export function coverageOf(view: ScreenView): MarkCoverageDelta {
  const marks = view.marks;
  const c = view.coverage;
  return {
    shots: 1,
    marks: marks.length,
    unnamed: marks.filter((m) => !(m.name ?? m.text ?? '').trim()).length,
    capped: (c?.capped ?? marks.length >= MAX_MARKS_LISTED) ? 1 : 0,
    deep: marks.filter((m) => m.shadow || m.frame).length,
    crossFrames: c?.crossFrames ?? marks.filter((m) => m.frame && m.frame !== 'same').length,
    namedByChrome: c?.namedByChrome ?? 0,
  };
}

/** The round's input: the text alone, or the text with the screenshots as image parts. */
export function assembleRoundInput(text: string, observation: Observation, status: string): unknown {
  return roundInput(text, observation.images.length ? (observation.images as ScreenView[]) : null, status);
}

/** The allowed-sites line of the stable prefix. */
export function sitesLine(ctx: BrowserContext): string {
  return `Allowed sites: ${ctx.ext.sites.text || 'any'}.`;
}

// The owner's opt-in masked record of a round (E62.3, #1398). The mark list as the round's input lists it (`describeView`), with two
// changes: the page's address loses its query and fragment, and a field's mark never carries what the field holds (a basic mark's label
// falls back to the field's value). The host masks the text with the trace's pattern table before it keeps it.

const FIELD_TAGS = new Set(['input', 'textarea', 'select']);
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

/** A page address without its query, fragment or credentials; null when it is not one. */
export function addressWithoutQuery(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return null;
  }
}

/** A mark as the record keeps it: a field keeps its name, kind, placeholder and state, never its text (which can be its value). */
export function recordedMark(m: ScreenMark): ScreenMark {
  const field = FIELD_TAGS.has(m.tag ?? '') || FIELD_ROLES.has(m.role ?? '');
  if (!field) return m;
  const { text: _text, ...rest } = m;
  return rest;
}

function isScreenView(v: unknown): v is ScreenView {
  return Boolean(v) && typeof v === 'object' && Array.isArray((v as ScreenView).marks) && ((v as ScreenView).screen === 'page' || (v as ScreenView).screen === 'desktop');
}

/** The view's text for the record: `describeView` of the view with the address cut and the fields' text left out. */
export function recordedViewText(v: ScreenView): string {
  return describeView({ ...v, url: addressWithoutQuery(v.url), marks: v.marks.map(recordedMark) });
}

/**
 * What this round showed the model (E62.3): the current screenshot's marks, or, when the page did not change and no new screenshot was
 * sent (E54.3), the marks of the last one (`shown: false`). Null when the round looked at nothing.
 */
export function roundStateView(ctx: BrowserContext, observation: Observation): RoundStateView | null {
  const shots = observation.images.filter(isScreenView);
  const current = shots.length ? shots[shots.length - 1]! : null;
  if (current) return { marks: recordedViewText(current), url: addressWithoutQuery(current.url), shown: true };
  const last = ctx.ext.state.view;
  if (observation.page && last && last.screen === 'page') return { marks: recordedViewText(last), url: addressWithoutQuery(last.url), shown: false };
  return null;
}
