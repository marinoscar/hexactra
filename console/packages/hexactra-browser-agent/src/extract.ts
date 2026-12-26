// page_extract (E60.8, #1346): read a page, or one section of it, the way the agent kept doing by hand with run_javascript in the E60.5
// measurement (run 3d522ac7: 23 of 49 steps). One fixed script, written here and never by the model:
//   * expand: click the collapsed "see more" / "show more" / "read more" / "…more" disclosure buttons in the scope (never a link, a submit
//     or form button, a menu or "More actions"): they only reveal text that is already on the page;
//   * load_more: scroll the scope's scroll container (or the page's largest scroll area) to its end until it stops growing, then put the
//     scroll position back, so lazily loaded entries are in the page;
//   * read the scope's rendered text (innerText, what a person sees), with consecutive duplicate lines removed (sites repeat a line for
//     screen readers), its section headings (each with a selector to scope the next call), and optionally its links;
//   * the capture time comes from the browser, for evidence.
// The text is paged at the policy's observation size: the result says where the next page starts. Pure: the script is a string; the
// formatting is a function of the script's value.
import { clip } from '@marinoscar/hexactra-agent';

/** The options of one extraction (the tool's arguments, defaults applied). */
export interface ExtractOptions {
  selector: string | null;
  expand: boolean;
  load_more: boolean;
  links: boolean;
}

/** The most characters the script returns: a page bigger than this is cut in the page, before it crosses the wire. */
export const EXTRACT_MAX_TEXT = 400_000;
/** The most sections and links listed. */
export const EXTRACT_MAX_SECTIONS = 40;
export const EXTRACT_MAX_LINKS = 100;
/** The most scroll steps of `load_more`, and the wait after each, so one call stays well inside the action timeout. */
export const EXTRACT_SCROLL_STEPS = 12;
export const EXTRACT_SCROLL_WAIT_MS = 400;

/** What the script returns. */
export interface ExtractValue {
  ok: boolean;
  error?: string;
  url?: string;
  title?: string;
  captured?: string;
  scope?: string;
  expanded?: number;
  loaded?: { container: string; steps: number; grew: boolean } | null;
  sections?: Array<{ heading: string; level: number; selector: string | null }>;
  links?: Array<{ text: string; href: string }>;
  text?: string;
  total?: number;
}

/** The text of a disclosure button that only reveals more of what is there. */
export const EXPAND_TEXT = /^(?:(?:…|\.\.\.)\s*)?(?:(?:see|show|read|view)\s+more|more)(?:\s*(?:…|\.\.\.))?$/i;
/** A bare "more" is a disclosure only after an ellipsis ("…more"): a plain "More" button is usually a menu. */
const BARE_MORE = /^more$/i;

/**
 * The script the extension evaluates, as an expression with top-level `await` (the extension's REPL mode). It returns an `ExtractValue`. It is built from the options alone (JSON-encoded), never from page or
 * model text other than the selector, which is passed as a JSON string to `querySelector`.
 */
export function extractScript(o: ExtractOptions): string {
  const opts = JSON.stringify({ ...o, maxText: EXTRACT_MAX_TEXT, maxSections: EXTRACT_MAX_SECTIONS, maxLinks: EXTRACT_MAX_LINKS, steps: EXTRACT_SCROLL_STEPS, wait: EXTRACT_SCROLL_WAIT_MS });
  // `await` first: the extension evaluates in REPL mode (`replMode: true`), where a returned Promise is awaited only through top-level await;
  // without it the value is the pending Promise, serialised as `{}` (#1348).
  return `/* hexactra:page-extract */ await (async (o) => {
  const EXPAND = ${EXPAND_TEXT.toString()};
  const BARE = ${BARE_MORE.toString()};
  let scope;
  try { scope = o.selector ? document.querySelector(o.selector) : (document.querySelector('main') || document.body); }
  catch (e) { return { ok: false, error: 'invalid selector' }; }
  if (!scope) return { ok: false, error: 'no element matches the selector' };
  const scopeName = o.selector || (scope === document.body ? 'body' : 'main');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const textOf = (el) => (typeof el.innerText === 'string' ? el.innerText : el.textContent || '');
  const label = (el) => (textOf(el) || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  // Each button is clicked at most once per call: a second pass (after load_more) must not collapse what the first opened (#1348).
  const clicked = new Set();
  const expandAll = async () => {
    let n = 0;
    for (const b of scope.querySelectorAll('button, [role="button"]')) {
      if (clicked.has(b) || b.closest('form') || b.getAttribute('type') === 'submit' || b.hasAttribute('aria-haspopup') || b.getAttribute('aria-expanded') === 'true' || b.disabled) continue;
      if (b.tagName === 'A' || b.closest('a')) continue;
      const t = label(b);
      if (!t || t.length > 40 || /action|option|menu|filter|sort/i.test(t) || !EXPAND.test(t)) continue;
      if (BARE.test(t) && !/^(…|\\.\\.\\.)/.test(t)) continue;
      clicked.add(b);
      b.click();
      n++;
    }
    if (n) await sleep(250);
    return n;
  };
  const describe = (el) => (el === document.scrollingElement || el === document.documentElement || el === document.body ? 'the page' : el.id ? '#' + el.id : el.tagName.toLowerCase());
  const scroller = () => {
    for (let el = scope; el && el !== document.body; el = el.parentElement) {
      const s = getComputedStyle(el).overflowY;
      if ((s === 'auto' || s === 'scroll') && el.scrollHeight > el.clientHeight + 50) return el;
    }
    let best = null;
    for (const el of document.querySelectorAll('body *')) {
      if (el.clientHeight < 200 || el.scrollHeight <= el.clientHeight + 200) continue;
      const s = getComputedStyle(el).overflowY;
      if ((s === 'auto' || s === 'scroll') && (!best || el.clientHeight * el.scrollHeight > best.clientHeight * best.scrollHeight)) best = el;
    }
    return best || document.scrollingElement || document.documentElement;
  };
  let expanded = 0;
  if (o.expand) expanded += await expandAll();
  let loaded = null;
  if (o.load_more) {
    const el = scroller();
    const start = el.scrollTop;
    const first = el.scrollHeight;
    let steps = 0, still = 0, last = el.scrollHeight;
    while (steps < o.steps && still < 2) {
      el.scrollTop = el.scrollHeight;
      steps++;
      await sleep(o.wait);
      if (el.scrollHeight === last) still++; else { still = 0; last = el.scrollHeight; }
    }
    el.scrollTop = start;
    loaded = { container: describe(el), steps, grew: el.scrollHeight > first };
    if (o.expand) expanded += await expandAll();
  }
  // The dialogs, sheets and menus that are closed but still laid out: transparent (fixed, absolute or a dialog) or a fixed box outside
  // the window, and ignoring the mouse.
  const closed = [];
  let seenNodes = 0;
  for (const el of scope.querySelectorAll('*')) {
    if ((seenNodes += 1) > 20000) break;
    const st = getComputedStyle(el);
    if (st.pointerEvents !== 'none' || st.display === 'none' || closed.some((c) => c.contains(el))) continue;
    const fixed = st.position === 'fixed';
    const r = el.getBoundingClientRect();
    const away = fixed && r.width > 0 && r.height > 0 && (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth);
    if (away || (parseFloat(st.opacity) <= 0.05 && (fixed || st.position === 'absolute' || el.matches('[role=dialog], [role=alertdialog], dialog')))) closed.push(el);
  }
  const sections = [];
  for (const h of scope.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')) {
    if (sections.length >= o.maxSections) break;
    const heading = label(h);
    if (!heading || h.getAttribute('aria-hidden') === 'true' || closed.some((c) => c.contains(h))) continue;
    const level = /^H[1-6]$/.test(h.tagName) ? Number(h.tagName[1]) : Number(h.getAttribute('aria-level')) || 2;
    const box = h.closest('section[id], [id]:not(main):not(body)');
    const selector = box && box !== scope && scope.contains(box) ? '#' + CSS.escape(box.id) : null;
    if (sections.length && sections[sections.length - 1].heading === heading) continue;
    sections.push({ heading: heading.slice(0, 120), level, selector });
  }
  const links = [];
  if (o.links) {
    const seen = new Set();
    for (const a of scope.querySelectorAll('a[href]')) {
      if (links.length >= o.maxLinks) break;
      const href = a.href;
      if (!/^https?:/.test(href) || seen.has(href)) continue;
      seen.add(href);
      links.push({ text: label(a).slice(0, 120), href: href.slice(0, 500) });
    }
  }
  const lines = [];
  let all = textOf(scope);
  // innerText reads transparent text: what a closed layer says is taken out, as whole lines (E61.22, as the extension's pageText does).
  for (const el of closed) {
    const words = textOf(el).trim();
    for (let at = words ? all.indexOf(words) : -1; at >= 0; at = all.indexOf(words, at + 1)) {
      const end = at + words.length;
      if ((at > 0 && !/[\\n\\t]/.test(all[at - 1])) || (end < all.length && !/[\\n\\t]/.test(all[end]))) continue;
      all = all.slice(0, at) + all.slice(end);
      break;
    }
  }
  for (const raw of all.split('\\n')) {
    const line = raw.replace(/[ \\t\\u00a0]+/g, ' ').trim();
    if (!line) { if (lines.length && lines[lines.length - 1] !== '') lines.push(''); continue; }
    let prev = lines.length - 1;
    while (prev >= 0 && lines[prev] === '') prev--;
    if (prev >= 0 && lines[prev] === line) continue;
    lines.push(line);
  }
  const text = lines.join('\\n').trim();
  return { ok: true, url: location.href, title: document.title, captured: new Date().toISOString(), scope: scopeName, expanded, loaded, sections, links, text: text.slice(0, o.maxText), total: text.length };
})(${opts})`;
}

/** What the model reads of one extraction, with the page of text from `offset` and at most `chars` characters. */
export function extractText(v: ExtractValue, offset: number, chars: number): { text: string; shown: number; total: number } {
  const all = v.text ?? '';
  const total = all.length;
  const from = Math.min(Math.max(0, offset), total);
  const part = all.slice(from, from + chars);
  const head: string[] = [`Page: ${v.url ?? ''} — ${clip(v.title ?? '', 200)}`, `Captured: ${v.captured ?? ''} (the browser's clock)`, `Scope: ${v.scope ?? ''}`];
  const did: string[] = [];
  if (v.expanded) did.push(`expanded ${v.expanded} "see more" control${v.expanded === 1 ? '' : 's'}`);
  if (v.loaded) did.push(v.loaded.grew ? `loaded more content by scrolling ${v.loaded.container} (${v.loaded.steps} steps; scroll position put back)` : `scrolled ${v.loaded.container} to its end: nothing more loaded`);
  if (did.length) head.push(`Done first: ${did.join('; ')}.`);
  if (v.sections?.length) head.push(`Sections (pass a selector to read one): ${v.sections.map((s) => `${'#'.repeat(Math.min(s.level, 6))} ${s.heading}${s.selector ? ` [${s.selector}]` : ''}`).join(' · ')}`);
  if (v.links?.length) head.push(`Links:\n${v.links.map((l) => `- ${l.text || '(no text)'}: ${l.href}`).join('\n')}`);
  const cut = (v.total ?? total) > total ? ` The page's text was cut at ${total.toLocaleString('en-US')} characters: read a section by its selector.` : '';
  const end = from + part.length;
  const range =
    total === 0
      ? 'Text: (none)'
      : end < total
        ? `Text (characters ${from.toLocaleString('en-US')}–${end.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}; call page_extract with offset ${end} and expand false for the next part):`
        : from > 0
          ? `Text (characters ${from.toLocaleString('en-US')}–${end.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}, the end):`
          : `Text (${total.toLocaleString('en-US')} characters, all of it):`;
  return { text: `${head.join('\n')}\n${range}${cut}${part ? `\n${part}` : ''}`, shown: part.length, total };
}
