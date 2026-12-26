// page_extract (E60.8, #1346): the script against a DOM (jsdom, with a small innerText), and the tool through executeTool against a fake
// browser: the expand filter, sections, duplicate lines, paging, a missing scope, the step's arguments and Stop first.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { GatePipeline, STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';
import { fakeBrowserRun } from '../src/testing';
import { extractScript, extractText, EXPAND_TEXT, type ExtractValue } from '../src/extract';
import { pageExtract } from '../src/tools/extract';
import { browserTools } from '../src/tools';

/** Runs the script over the HTML in jsdom, in a child process (see fixtures/run-in-dom.mjs). */
function run(html: string, opts: Partial<Parameters<typeof extractScript>[0]> = {}): { value: ExtractValue; clicked: string[] } {
  const script = extractScript({ selector: null, expand: true, load_more: false, links: false, ...opts });
  const out = execFileSync(process.execPath, [join(__dirname, 'fixtures', 'run-in-dom.mjs')], { input: JSON.stringify({ html, script }), encoding: 'utf8' });
  return JSON.parse(out) as { value: ExtractValue; clicked: string[] };
}

const PROFILE = `
<main>
  <section id="about"><h2>About</h2><p>Leads data and analytics.</p><p id="rest" hidden>Builds teams on three continents.</p>
    <button id="more" data-reveals="rest">…more</button></section>
  <section id="experience"><h2>Experience</h2><h2>Experience</h2><ul><li>IT Manager</li><li>IT Manager</li><li>Data Lead</li></ul></section>
  <button id="menu" aria-haspopup="menu">More</button>
  <button id="actions">More actions</button>
  <form><button id="formbtn">See more</button></form>
  <a id="link" href="/details/skills/">Show more</a>
</main>`;

describe('the page_extract script', () => {
  it('expands only disclosure buttons, lists sections with selectors, drops duplicate lines and stamps the capture', async () => {
    const { value: v, clicked } = run(PROFILE);
    expect(v.ok).toBe(true);
    expect(clicked).toEqual(['more']);
    expect(v.expanded).toBe(1);
    expect(v.scope).toBe('main');
    expect(v.url).toBe('https://site.example.test/in/someone/');
    expect(v.captured).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(v.text).toContain('Builds teams on three continents.');
    expect(v.text!.match(/IT Manager/g)).toHaveLength(1);
    expect(v.sections).toEqual([
      { heading: 'About', level: 2, selector: '#about' },
      { heading: 'Experience', level: 2, selector: '#experience' },
    ]);
    expect(v.links).toEqual([]);
  });

  it('leaves out a dialog that is closed but still laid out, and keeps content that fades in on scroll (E61.22, #1642)', () => {
    const page = (sheet: string) =>
      `<main><h2>Pay</h2>\n<p>Choose a method.</p>\n<div role="dialog" style="position:fixed;${sheet}"><h2>Switch the method?</h2></div>\n<p style="opacity:0;pointer-events:none">Fades in later.</p></main>`;
    const shut = run(page('opacity:0;pointer-events:none')).value;
    expect(shut.text).not.toContain('Switch the method?');
    expect(shut.sections!.map((s) => s.heading)).toEqual(['Pay']);
    expect(shut.text).toContain('Choose a method.');
    expect(shut.text).toContain('Fades in later.');
    const open = run(page('opacity:1')).value;
    expect(open.text).toContain('Switch the method?');
    expect(open.sections!.map((s) => s.heading)).toEqual(['Pay', 'Switch the method?']);
  });

  it('reads one section by selector, lists links when asked, and leaves collapsed text alone with expand false', async () => {
    const v = run(PROFILE, { selector: '#about', expand: false, links: false }).value;
    expect(v.scope).toBe('#about');
    expect(v.text).not.toContain('three continents');
    expect(v.text).not.toContain('Experience');
    const all = run(PROFILE, { expand: false, links: true }).value;
    expect(all.links).toEqual([{ text: 'Show more', href: 'https://site.example.test/details/skills/' }]);
  });

  it('says when the selector matches nothing or is not valid', async () => {
    expect(run(PROFILE, { selector: '#nope' }).value).toEqual({ ok: false, error: 'no element matches the selector' });
    expect(run(PROFILE, { selector: '##' }).value).toEqual({ ok: false, error: 'invalid selector' });
  });

  it('load_more scrolls the page and puts the position back (no layout in jsdom: nothing grows)', async () => {
    const v = run(PROFILE, { load_more: true, expand: false }).value;
    expect(v.loaded).toMatchObject({ grew: false });
    expect(v.loaded!.steps).toBeGreaterThan(0);
  });

  it('awaits its own work at the top level, as the extension\'s REPL-mode evaluate needs (#1348)', () => {
    // Without the leading await, Runtime.evaluate with replMode returns the pending Promise, serialised as {} (run 2ac5c6ea).
    expect(extractScript({ selector: null, expand: true, load_more: false, links: false })).toMatch(/^\/\* hexactra:page-extract \*\/ await \(async \(o\) => \{/);
  });

  it('clicks a toggle once per call, also with load_more (#1348)', () => {
    const html = '<main><section id="s"><h2>S</h2><p id="t" hidden>Shown</p><button id="toggle" data-toggles="t">See more</button></section></main>';
    const { value, clicked } = run(html, { load_more: true });
    expect(clicked).toEqual(['toggle']);
    expect(value.expanded).toBe(1);
    expect(value.text).toContain('Shown');
  });

  it('the disclosure words', () => {
    for (const t of ['see more', 'Show more', '…more', '… more', '...see more', 'read more']) expect(EXPAND_TEXT.test(t)).toBe(true);
    for (const t of ['Show more results', 'Show all 12 experiences', 'Send', 'Load more comments']) expect(EXPAND_TEXT.test(t)).toBe(false);
  });
});

describe('extractText: what the model reads', () => {
  const v: ExtractValue = { ok: true, url: 'https://site.example.test/a', title: 'A', captured: '2026-12-04T12:00:00.000Z', scope: 'main', expanded: 2, loaded: { container: '#workspace', steps: 3, grew: true }, sections: [{ heading: 'About', level: 2, selector: '#about' }], links: [], text: 'x'.repeat(2500), total: 2500 };

  it('pages the text and says where the next part starts', () => {
    const first = extractText(v, 0, 1000);
    expect(first.text).toContain('Page: https://site.example.test/a — A');
    expect(first.text).toContain('Captured: 2026-12-04T12:00:00.000Z');
    expect(first.text).toContain('Done first: expanded 2 "see more" controls; loaded more content by scrolling #workspace (3 steps; scroll position put back).');
    expect(first.text).toContain('Sections (pass a selector to read one): ## About [#about]');
    expect(first.text).toContain('Text (characters 0–1,000 of 2,500; call page_extract with offset 1000 and expand false for the next part):');
    expect(extractText(v, 2000, 1000).text).toContain('Text (characters 2,000–2,500 of 2,500, the end):');
    expect(extractText({ ...v, text: 'short', total: 5 }, 0, 1000).text).toContain('Text (5 characters, all of it):\nshort');
  });
});

describe('the page_extract tool', () => {
  const call = (r: ReturnType<typeof fakeBrowserRun>, args: unknown) => executeTool(r.ctx, pageExtract as never, args, new GatePipeline(r.gates as never) as never);
  const ARGS = { selector: '#about', expand: null, load_more: true, links: null, offset: null };

  it('is offered right after read_text', () => {
    const names = browserTools.core.map((t) => t.name);
    expect(names.indexOf('page_extract')).toBe(names.indexOf('read_text') + 1);
  });

  it('evaluates our script, records the arguments only, and pages at the observation size', async () => {
    const r = fakeBrowserRun();
    r.browser.results.set('evaluate', { type: 'object', value: { ok: true, url: 'https://site.example.test/a', title: 'A', captured: '2026-12-04T12:00:00.000Z', scope: '#about', expanded: 1, loaded: null, sections: [], links: [], text: 'y'.repeat(5000), total: 5000 } });
    const out = await call(r, ARGS);
    expect(out).toContain('Text (characters 0–4,000 of 5,000; call page_extract with offset 4000');
    expect(r.browser.actions).toHaveLength(1);
    expect(String(r.browser.actions[0]!.script)).toMatch(/^\/\* hexactra:page-extract \*\//);
    expect(String(r.browser.actions[0]!.script)).toContain('"selector":"#about","expand":true,"load_more":true,"links":false');
    const row = r.store.rows().at(-1)!;
    expect(row).toMatchObject({ action: 'page_extract', ok: true, summary: 'read 4,000 of 5,000 characters of #about, after expanding 1' });
    expect(JSON.stringify(row.args)).not.toContain('script');
    expect(JSON.stringify(row)).not.toContain('yyyy');
  });

  it('says how to recover when the section is not there', async () => {
    const r = fakeBrowserRun();
    r.browser.results.set('evaluate', { type: 'object', value: { ok: false, error: 'no element matches the selector' } });
    expect(await call(r, ARGS)).toBe('Failed: no element matches the selector (#about). Call page_extract with selector null to read the whole page, and use a section\'s selector from its list.');
    expect(r.store.rows().at(-1)).toMatchObject({ action: 'page_extract', ok: false });
  });

  it('Stop comes first: nothing is sent', async () => {
    const r = fakeBrowserRun();
    r.control.requested = true;
    expect(await call(r, ARGS)).toBe(STOPPED_TEXT);
    expect(r.browser.actions).toEqual([]);
  });
});
