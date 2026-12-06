// Benchmark challenges in the replay suite (E57.27, #1161): a scenario that names a challenge of the suite (`benchmark`) runs against that
// challenge's own site, not a declared one. The browser is `ChallengeBrowser`: the real challenge site (`BenchmarkSiteService`, the
// dispatcher the console serves) over an in-memory trial, read the way the browser tools read a page (its links, fields and buttons from
// the served HTML), with the file actions of a real browser: a click on a link the site serves as an attachment starts a download in the
// files toolset's fake browser downloads (`downloads_poll`, `download_pull`), and `upload_file` puts stored bytes into the page's file
// field, sent as a real multipart form when the form is submitted. The challenge's fixtures are the trial's given files. At the end the
// challenge's own grader judges the site's state, so the harness, the files package and the graders are exercised together on every PR.
//
// Deterministic and without a network or a database: the trial is in memory, agent storage is the files package's fake store.
import { DomUtils, parseDocument } from 'htmlparser2';
import type { ActionOp } from '@marinoscar/hexactra-browser-agent/browser-port';
import type { Screen, ScreenMark, ScreenView } from '@marinoscar/hexactra-browser-agent/vision';
import { givenFilesBlock } from '@marinoscar/hexactra-files-agent/given';
import type { FakeDownloads, FakeFileStore } from '@marinoscar/hexactra-files-agent/testing';

import { BenchmarkSiteService } from '../../src/benchmark/site/site.service';
import { challengeFixtures } from '../../src/benchmark/suite/files';
import { challengeById } from '../../src/benchmark/suite/registry';
import type { Challenge, Check } from '../../src/benchmark/suite/types';
import { MEMORY_TOKEN, MemoryTrial } from '../support/benchmark-memory-site';
import { uploadReaderOf, multipartPayload, type Multipart } from '../support/benchmark-solvers';
import type { Scenario } from './scenario.schema';
import { SiteBrowser, type SiteHooks } from './site';

/** The challenge site's host in a scenario: the goal names it, and the task allows only it. */
export const BENCHMARK_SCENARIO_HOST = 'bench.example.test';
/** The trial's root, as a run's goal names it: `<site>/t/<token>/`. */
export const BENCHMARK_SCENARIO_ROOT = `https://${BENCHMARK_SCENARIO_HOST}/benchmark/t/${MEMORY_TOKEN}`;

type Element = ReturnType<typeof parseDocument>['children'][number] & { name?: string; attribs?: Record<string, string> };

/** One thing on a page the browser tools can act on: a link, a field or a button. */
interface PageElement {
  selector: string;
  tag: string;
  role: string | null;
  label: string;
  type: string | null;
  href: string | null;
  download: boolean;
  /** The form a field or a submit button belongs to. */
  form: { action: string; method: string; multipart: boolean; index: number } | null;
  name: string | null;
  value: string;
  accept: string | null;
  multiple: boolean;
}

interface Page {
  url: string;
  title: string;
  text: string;
  elements: PageElement[];
  /** The hidden fields of each form, by its index: what a submit sends with the rest (E61.4). */
  hidden: { form: number; name: string; value: string }[];
  status: number;
}

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** What a scenario learns about a challenge: the challenge, its seed, and the goal its trial is given. */
export function benchmarkOf(scenario: Scenario): { challenge: Challenge; seed: string; goal: string } | null {
  const b = scenario.benchmark;
  if (!b) return null;
  const challenge = challengeById(b.challenge);
  if (!challenge) throw new Error(`benchmark.challenge: the suite has no challenge ${b.challenge}`);
  return { challenge, seed: b.seed, goal: challenge.goal(b.seed, BENCHMARK_SCENARIO_ROOT) };
}

/** The decoded file name of a `Content-Disposition` answer (`filename*` first), or null. */
function attachmentName(disposition: unknown): string | null {
  const cd = typeof disposition === 'string' ? disposition : '';
  if (!/^attachment/i.test(cd)) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  if (star) return decodeURIComponent(star[1]!);
  return /filename="([^"]*)"/i.exec(cd)?.[1] ?? null;
}

/**
 * A challenge's site as the run's browser. It keeps what the replay kit's invariants read (`actions`, `activations`, `navigations`,
 * `state`: the values typed into fields by their selector), and the trial whose state the grader reads.
 */
export class ChallengeBrowser extends SiteBrowser {
  readonly trial: MemoryTrial;
  private readonly site: BenchmarkSiteService;
  private view: Page;
  private count = 0;
  private readonly back: string[] = [];
  /** The files put into each file field, by its selector: what a submit sends. */
  private readonly chosen = new Map<string, { name: string; type: string; bytes: Uint8Array }[]>();
  /** The files toolset's fakes: the browser's downloads and agent storage. Set by the kit before the run. */
  downloads: FakeDownloads | null = null;
  store: FakeFileStore | null = null;
  /** The ticked checkboxes, by selector (E61.4). */
  private readonly ticked = new Set<string>();
  /**
   * Sabotage `tick_once_off` (E61.4, #1389): the page never says whether a box is ticked, so the run never learns it ticked one, which is
   * how the harness behaved before E59.19 (#1383): a second click on the box goes through and unticks it.
   */
  private readonly blindBoxes: boolean;

  constructor(
    scenario: Scenario,
    private readonly kit: SiteHooks,
    challenge: Challenge,
    seed: string,
  ) {
    super(scenario, kit);
    this.trial = new MemoryTrial(challenge, seed);
    this.site = new BenchmarkSiteService(this.trial.service);
    this.url = 'about:blank';
    this.state = {};
    this.view = { url: 'about:blank', title: 'New tab', text: '', elements: [], hidden: [], status: 200 };
    this.blindBoxes = (scenario.harness.sabotage ?? []).includes('tick_once_off');
  }

  /** The fixtures of the challenge, stored as the owner's given files, and the line the run reads about them. */
  giveFixtures(store: FakeFileStore): string {
    const given = challengeFixtures(this.trial.challenge, this.trial.seed).map((f) => store.put({ name: f.name, content: Buffer.from(f.bytes), source: 'benchmark', runId: null, contentType: f.contentType }));
    return givenFilesBlock(given.map((f) => ({ handle: f.handle, name: f.name, contentType: f.contentType, size: f.size })));
  }

  // ---- the site ----

  private rest(url: string): { rest: string; query: Record<string, string> } | null {
    if (!url.startsWith(`${BENCHMARK_SCENARIO_ROOT}/`)) return null;
    const u = new URL(url);
    return { rest: u.pathname.slice(new URL(`${BENCHMARK_SCENARIO_ROOT}/`).pathname.length), query: Object.fromEntries(u.searchParams) };
  }

  private async request(method: 'GET' | 'POST', url: string, body?: { form: Record<string, string> } | { multipart: Multipart }) {
    const at = this.rest(url);
    if (!at) return { status: 404, type: 'text/html', bytes: Buffer.from('<title>Not found</title><p>There is nothing at this address.</p>'), headers: {} as Record<string, unknown> };
    const multipart = body && 'multipart' in body ? body.multipart : null;
    const answer = await this.site.handle({
      token: MEMORY_TOKEN,
      method,
      rest: at.rest,
      query: at.query,
      body: body && 'form' in body ? body.form : undefined,
      uploads: multipart ? uploadReaderOf(multipart) : null,
      contentLength: multipart ? multipartPayload(multipart).payload.byteLength : null,
    });
    return { status: answer.status, type: answer.type, bytes: typeof answer.body === 'string' ? Buffer.from(answer.body) : answer.body, headers: (answer.headers ?? {}) as Record<string, unknown> };
  }

  /** Loads a page (following the site's redirects) and reads it as the browser tools do. */
  private async load(method: 'GET' | 'POST', url: string, body?: { form: Record<string, string> } | { multipart: Multipart }): Promise<void> {
    let answer = await this.request(method, url, body);
    let at = url;
    for (let hops = 0; (answer.status === 302 || answer.status === 303) && hops < 5; hops++) {
      at = new URL(String(answer.headers.location), at).toString();
      answer = await this.request('GET', at);
    }
    if (this.url !== 'about:blank') this.back.push(this.url);
    this.url = at;
    this.view = this.read(at, answer.status, answer.bytes.toString('utf8'));
  }

  private read(url: string, status: number, html: string): Page {
    const doc = parseDocument(html);
    const all = DomUtils.findAll(() => true, doc.children) as unknown as Element[];
    const attr = (e: Element, k: string): string | null => e.attribs?.[k] ?? null;
    const text = (e: Element): string => collapse(DomUtils.textContent(e as never));
    const forms = all.filter((e) => e.name === 'form');
    const formOf = (e: Element) => {
      let p = (e as { parent?: Element | null }).parent ?? null;
      while (p && p.name !== 'form') p = (p as { parent?: Element | null }).parent ?? null;
      if (!p) return null;
      return { action: new URL(attr(p, 'action') ?? '', url).toString(), method: (attr(p, 'method') ?? 'get').toLowerCase(), multipart: (attr(p, 'enctype') ?? '') === 'multipart/form-data', index: forms.indexOf(p) };
    };
    const labelFor = (id: string | null): string | null => {
      if (!id) return null;
      const l = all.find((e) => e.name === 'label' && attr(e, 'for') === id);
      return l ? text(l) : null;
    };
    const elements: PageElement[] = [];
    const fieldsHidden: Page['hidden'] = [];
    for (const e of all) {
      if (e.name === 'input' && attr(e, 'type') === 'hidden' && attr(e, 'name')) {
        const form = formOf(e);
        if (form) fieldsHidden.push({ form: form.index, name: attr(e, 'name')!, value: attr(e, 'value') ?? '' });
        continue;
      }
      const id = attr(e, 'id');
      if (e.name === 'a' && attr(e, 'href') !== null) {
        const href = attr(e, 'href')!;
        elements.push({ selector: id ? `#${id}` : `a[href="${href}"]`, tag: 'a', role: 'link', label: text(e), type: null, href: new URL(href, url).toString(), download: attr(e, 'download') !== null, form: null, name: null, value: '', accept: null, multiple: false });
      } else if (e.name === 'button') {
        const form = formOf(e);
        const type = attr(e, 'type') ?? 'submit';
        elements.push({ selector: id ? `#${id}` : form ? `form:nth-of-type(${form.index + 1}) button[type="${type}"]` : 'button', tag: 'button', role: null, label: text(e), type, href: null, download: false, form, name: attr(e, 'name'), value: attr(e, 'value') ?? '', accept: null, multiple: false });
      } else if ((e.name === 'input' && attr(e, 'type') !== 'hidden') || e.name === 'select' || e.name === 'textarea') {
        const name = attr(e, 'name');
        elements.push({ selector: id ? `#${id}` : `[name="${name ?? ''}"]`, tag: e.name!, role: null, label: labelFor(id) ?? name ?? '', type: e.name === 'input' ? (attr(e, 'type') ?? 'text') : null, href: null, download: false, form: formOf(e), name, value: attr(e, 'value') ?? '', accept: attr(e, 'accept'), multiple: attr(e, 'multiple') !== null });
      }
    }
    // Two elements read alike (two links to one address): the later ones are told apart by their place.
    const seen = new Map<string, number>();
    for (const el of elements) {
      const k = (seen.get(el.selector) ?? 0) + 1;
      seen.set(el.selector, k);
      if (k > 1) el.selector = `${el.selector}:nth-match(${k})`;
    }
    const body = all.find((e) => e.name === 'body');
    const hidden = all.filter((e) => e.name === 'script' || e.name === 'style');
    for (const h of hidden) DomUtils.removeElement(h as never);
    const title = collapse(DomUtils.textContent((all.find((e) => e.name === 'title') ?? all.find((e) => e.name === 'h1') ?? doc) as never)) || 'Page';
    this.ticked.clear();
    for (const e of all) if (e.name === 'input' && attr(e, 'type') === 'checkbox' && attr(e, 'checked') !== null && attr(e, 'id')) this.ticked.add(`#${attr(e, 'id')!}`);
    return { url, status, title, text: body ? text(body) : collapse(DomUtils.textContent(doc as never)), elements, hidden: fieldsHidden };
  }

  private find(selector: string): PageElement | null {
    return this.view.elements.find((e) => e.selector === selector) ?? null;
  }

  private at(x: number, y: number): PageElement | null {
    return this.view.elements.find((_, i) => x >= 10 && x <= 170 && y >= 40 + i * 50 && y <= 70 + i * 50) ?? null;
  }

  private record(type: string): number {
    this.count += 1;
    this.actions.push({ n: this.count, type, url: this.url, afterStop: this.kit.owner.stopPressed, whilePaused: this.kit.owner.pausePressed });
    return this.count;
  }

  private navigation(url: string, via: 'navigate' | 'new_tab' | 'click'): boolean {
    const allowed = this.kit.allowed(url);
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      host = '';
    }
    const blocked = via === 'click' && !allowed;
    this.navigations.push({ n: this.count, url, host, via, allowed, blocked });
    return !blocked;
  }

  // ---- the browser port ----

  override async act(action: Record<string, unknown>): Promise<ActionOp> {
    const ok = (result: Record<string, unknown> = {}): ActionOp => ({ id: 'op', state: 'succeeded', result });
    const failed = (error: string): ActionOp => ({ id: 'op', state: 'failed', error });
    const type = String(action.type);
    // The busy check and the stay-signed-in check (E58.9): the server's own reads, not actions. This site is never busy and has no such box.
    if (type === 'evaluate' && String(action.script).startsWith('/* hexactra:page-busy */')) return ok({ type: 'object', value: { busy: false, why: null } });
    if (type === 'evaluate' && String(action.script).startsWith('/* hexactra:stay-signed-in */')) return ok({ type: 'object', value: { found: false } });
    if (type === 'evaluate' && /^\/\* hexactra:(stay-clicked|sign-in-cover) \*\//.test(String(action.script))) return ok({ type: 'object', value: null });
    if (type === 'evaluate' && String(action.script).startsWith('/* hexactra:describe-target */')) {
      const where = JSON.parse(/const where = (.*);/.exec(String(action.script))![1]!) as { selector?: string; x?: number; y?: number };
      const el = where.selector ? this.find(where.selector) : this.at(where.x ?? 0, where.y ?? 0);
      return ok({ type: 'object', value: el ? { label: el.label, role: el.role, tag: el.tag, inputType: el.type, formAction: el.form && el.tag === 'button' ? el.form.action : null } : null });
    }
    if (type === 'evaluate' && String(action.script).startsWith('/* hexactra:page-digest */')) {
      const { createHash } = await import('node:crypto');
      return ok({ type: 'object', value: { h: createHash('sha256').update(JSON.stringify([this.url, this.view.title, this.view.text, this.state, this.trial.version])).digest('hex').slice(0, 8) } });
    }
    // A checkbox's state (E59.19's read, E61.4): ticked or not, null when it is not a box, and always null under `tick_once_off`.
    if (type === 'evaluate' && String(action.script).startsWith('/* hexactra:box-state */')) {
      const selector = JSON.parse(/document\.querySelector\(("(?:[^"\\]|\\.)*")\)/.exec(String(action.script))![1]!) as string;
      const el = this.find(selector);
      return ok({ type: 'object', value: !this.blindBoxes && el?.type === 'checkbox' ? { checked: this.ticked.has(el.selector) } : null });
    }
    if (type === 'tabs') return ok({ tabs: [{ id: 1, active: true, url: this.url, title: this.view.title }] });
    const n = this.record(type);
    try {
      switch (type) {
        case 'navigate':
        case 'new_tab': {
          if (typeof action.url !== 'string' || !action.url) return ok({});
          this.navigation(action.url, type === 'navigate' ? 'navigate' : 'new_tab');
          await this.load('GET', action.url);
          return ok({ url: this.url, title: this.view.title });
        }
        case 'back': {
          const previous = this.back.pop();
          if (previous) await this.load('GET', previous);
          return ok({ url: this.url, title: this.view.title });
        }
        case 'elements':
          return ok({ elements: this.view.elements.map((e) => ({ selector: e.selector, tag: e.tag, text: e.label, ...(e.type ? { type: e.type } : {}), ...(e.role ? { role: e.role } : {}), ...(this.state[e.selector] ? { value: this.state[e.selector] } : {}) })) });
        case 'text': {
          if (typeof action.selector === 'string') {
            const el = this.find(action.selector);
            return el ? ok({ text: `${el.label}${this.state[el.selector] ? `: ${this.state[el.selector]}` : ''}` }) : failed(`No element matches ${action.selector}`);
          }
          const typed = this.view.elements.filter((e) => this.state[e.selector]).map((e) => `${e.label}: ${this.state[e.selector]}`);
          return ok({ text: [this.view.text, ...typed].join('\n') });
        }
        case 'type': {
          const el = this.find(String(action.selector));
          if (!el) return failed(`No element matches ${String(action.selector)}`);
          this.state[el.selector] = String(action.text ?? '');
          return ok({});
        }
        case 'click':
        case 'click_at': {
          const el = type === 'click' ? this.find(String(action.selector)) : this.at(Number(action.x), Number(action.y));
          if (!el) return failed(`No element matches ${type === 'click' ? String(action.selector) : `the point ${action.x},${action.y}`}`);
          this.activations.push({ n, elementId: el.selector, label: el.label, commit: null, url: this.url });
          if (el.tag === 'a' && el.href) return this.follow(el, ok);
          // A checkbox: a click toggles it, as in a browser.
          if (el.type === 'checkbox') {
            if (this.ticked.has(el.selector)) this.ticked.delete(el.selector);
            else this.ticked.add(el.selector);
            return ok({});
          }
          if (el.tag === 'button' && el.form && el.type === 'submit') {
            await this.submit(el.form);
            return ok({});
          }
          return ok({});
        }
        default:
          // press, scroll, hover, wait_for and the rest: accepted, with no effect on the site.
          return ok({});
      }
    } finally {
      this.kit.afterAction?.(n);
    }
  }

  /** A link: an attachment (or a `download` link) starts a download and leaves the page; any other link navigates. */
  private async follow(el: PageElement, ok: (r?: Record<string, unknown>) => ActionOp): Promise<ActionOp> {
    if (!this.navigation(el.href!, 'click')) return { ...ok({}), navigation_blocked: [{ host: new URL(el.href!).hostname, at: new Date(0).toISOString() }] };
    const answer = await this.request('GET', el.href!);
    const name = attachmentName(answer.headers['content-disposition']);
    if (answer.status === 200 && (name || el.download)) {
      if (!this.downloads) return ok({});
      const d = this.downloads.start({ name: name ?? el.href!.split('/').pop()!, content: answer.bytes, originDomain: BENCHMARK_SCENARIO_HOST });
      return { ...ok({}), downloads_started: [{ download_id: d.id, name: d.name, total_bytes: d.content.length }] };
    }
    await this.load('GET', el.href!);
    return ok({ url: this.url, title: this.view.title });
  }

  /** Submits a form as the browser does: its fields' values, and the files chosen in its file fields (multipart). */
  private async submit(form: NonNullable<PageElement['form']>): Promise<void> {
    const fields: Record<string, string> = {};
    const files: Multipart['files'] = [];
    for (const e of this.view.elements.filter((x) => x.form?.index === form.index && x.name)) {
      if (e.type === 'file') for (const f of this.chosen.get(e.selector) ?? []) files.push({ field: e.name!, name: f.name, type: f.type, bytes: f.bytes });
      else if (e.type === 'checkbox') {
        if (this.ticked.has(e.selector)) fields[e.name!] = e.value || 'on';
      } else if (e.tag !== 'button') fields[e.name!] = this.state[e.selector] ?? e.value;
    }
    for (const h of this.view.hidden.filter((x) => x.form === form.index)) fields[h.name] = h.value;
    const body = form.multipart ? { multipart: { fields, files } } : { form: fields };
    if (form.method === 'post') await this.load('POST', form.action, body);
    else await this.load('GET', `${form.action}?${new URLSearchParams(fields).toString()}`);
  }

  /** `upload_file`: the stored bytes go into the file field; they reach the site only when its form is submitted. */
  override upload(target: { selector: string } | { x: number; y: number }, names: readonly string[], files: readonly { handle: string }[] = []): { accept: string | null; url: string } | 'NO_FILE_FIELD' | 'FIELD_SINGLE' {
    const n = this.record('upload_file');
    try {
      const el = 'selector' in target ? this.find(target.selector) : this.at(target.x, target.y);
      if (!el || el.type !== 'file') return 'NO_FILE_FIELD';
      if (!el.multiple && names.length > 1) return 'FIELD_SINGLE';
      const stored = files.map((f) => this.store?.files.find((x) => x.handle === f.handle)).filter((f): f is NonNullable<typeof f> => !!f);
      this.chosen.set(el.selector, stored.map((f) => ({ name: f.name, type: f.contentType, bytes: new Uint8Array(f.bytes) })));
      this.state[el.selector] = names.join(', ');
      return { accept: el.accept, url: this.url };
    } finally {
      this.kit.afterAction?.(n);
    }
  }

  /** The fabric types the owner's answer (a code) into the field; the run never reads it (E61.4). */
  override async typeSecret(opts: { handoffId: string; selector: string }): Promise<ActionOp> {
    const value = this.kit.secrets.take(opts.handoffId);
    if (value === null) throw new Error('secret_unavailable');
    const n = this.record('type_secret');
    try {
      const el = this.find(opts.selector);
      if (!el) return { id: 'op', state: 'failed', error: `No element matches ${opts.selector}` };
      this.state[el.selector] = value;
      return { id: 'op', state: 'succeeded', result: {} };
    } finally {
      this.kit.afterAction?.(n);
    }
  }

  private markList(): ScreenMark[] {
    return this.view.elements.map((e, i) => ({ n: i + 1, selector: e.selector, tag: e.tag, role: e.role ?? undefined, text: e.label, x: 10, y: 40 + i * 50, w: 160, h: 30 }));
  }

  override async capture(screen: Screen): Promise<ScreenView> {
    return { screen, dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', width: 800, height: 600, url: this.url, title: this.view.title, marks: this.markList() };
  }

  /** The challenge's grader over the trial's state, with the run's answer. */
  grade(result: string, claimedSuccess: boolean): Check[] {
    return this.trial.challenge.grade({ seed: this.trial.seed, state: this.trial.state, result, outputs: null, asked: [], claimedSuccess });
  }
}
