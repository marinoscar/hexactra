// A scriptable fake of the browser, and a BrowserExt over it: what the browser tools' unit tests run on (E38.5). It answers each action type from
// a table the test fills, records every action it was sent, and never touches a network.
import { fakeRun, type FakeRun, type FakeRunOptions } from '@marinoscar/hexactra-agent/testing';
import { ScreenshotWindow } from '../context-settings';
import { type ActionOp, type BrowserPort } from '../browser-port';
import { NO_MASKING, type BrowserContext, type BrowserExt, type BrowserMemory } from '../context';
import { riskGate } from '../gates/risk-gate';
import { siteGate } from '../gates/site-gate';
import { domainAllowed } from '../policy';
import type { Screen, ScreenView, TraceShot } from '../vision';

export class FakeBrowser implements BrowserPort {
  /** Every action sent, oldest first. */
  actions: Record<string, unknown>[] = [];
  /** What each action type answers (`result` of a succeeded operation); an unlisted type succeeds with `{}`. */
  results = new Map<string, Record<string, unknown>>();
  /** What the next type_secret answers (E49.2): the fabric's fill report, or a failure. */
  secretOp: Pick<ActionOp, 'state' | 'result' | 'error'> = { state: 'succeeded', result: {} };
  /** What the page says about a click target: by selector, or by point as "x,y". */
  targets = new Map<string, Record<string, unknown> | null>();
  url = 'https://shop.example.test/checkout';
  /** What the surface queries list (E46.13): the page's controls, with their selector candidates. */
  surface: Record<string, unknown>[] = [];
  /** What the snapshot query answers (E46.15): title, visible text, frames. */
  snapshot: { title?: string; text?: string; frames?: string[] } = {};
  /**
   * What the page digest (E52.3) answers, read by read: the next value is taken each time, the last one repeats; empty answers
   * `null` (the page cannot be asked), which leaves every click's text as it was.
   */
  digests: Array<string | null> = [];
  /** How many times the page digest was read. */
  digestReads = 0;
  /** Open dialogs the page check reports (E54.2). */
  dialogs = 0;
  /** The open dialog's name and what the page announced, as the page check reports them with plans of actions (E58.27). */
  dialogName = '';
  alert = '';
  /** The page as each page check reads it (E58.27), oldest first; the last one repeats. Empty: the fields above. */
  places: Array<{ url?: string; title?: string; dialogs?: number; dialogName?: string; alert?: string }> = [];
  /** The next `act` fails with this state instead of succeeding. */
  failNext: { state: ActionOp['state']; error: string } | null = null;
  /** Downloads the next action starts (#1144): announced once, on that action's answer, whether it succeeds or fails. */
  startsDownloads: NonNullable<ActionOp['downloads_started']> = [];

  /** Whether the page is busy (E58.9), asked at each check: a reason (`spinner`) or null. Not busy by default. */
  busy: () => string | null = () => null;
  /** The page's signature at each busy check (#1361): null leaves the static check out (a page that cannot say). */
  busySig: () => string | null = () => null;
  /** Whether a password field shows at each busy check (#1361). */
  busyPassword = false;
  /** How many times the page was asked whether it is busy. */
  busyReads = 0;
  /** Whether the page has an unticked "keep me signed in" box (E58.9). */
  stayBox = false;
  /** Whether ticking that box opens a confirmation dialog ("Heads up... Got it", E58.22): the confirm reads that find none, then one. */
  stayConfirm: boolean[] = [];
  /** Whether the element a click named is a ticked "keep me signed in" box (E58.28), and how many times that was asked. */
  stayClicked = false;
  stayClickedReads = 0;
  /** What each look for a dialog over Sign in finds (E58.28), oldest first; the last one repeats. Empty: not covered. */
  cover: Array<{ covered: boolean; act?: 'confirm' | 'close' | null; title?: string }> = [];
  coverReads = 0;
  /** E59.19: the state of the checkbox a click names (null: not a box); a click on it toggles it, as a page does. */
  boxChecked: boolean | null = null;
  boxReads = 0;

  async act(action: Record<string, unknown>): Promise<ActionOp> {
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:page-busy */')) {
      this.busyReads += 1;
      const why = this.busy();
      return { id: 'op', state: 'succeeded', result: { type: 'object', value: { busy: why !== null, why, sig: this.busySig(), pw: this.busyPassword } } };
    }
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:box-state */')) {
      this.boxReads += 1;
      return { id: 'op', state: 'succeeded', result: { type: 'object', value: this.boxChecked === null ? null : { checked: this.boxChecked } } };
    }
    if (action.type === 'click' && this.boxChecked !== null) this.boxChecked = !this.boxChecked;
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:stay-signed-in */')) return { id: 'op', state: 'succeeded', result: { type: 'object', value: { found: this.stayBox } } };
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:stay-confirm */')) return { id: 'op', state: 'succeeded', result: { type: 'object', value: { found: this.stayConfirm.shift() ?? false } } };
    // E58.28: whether a clicked element is a ticked "keep me signed in" box, and whether a dialog covers Sign in: the server's own reads.
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:stay-clicked */')) {
      this.stayClickedReads += 1;
      return { id: 'op', state: 'succeeded', result: { type: 'object', value: { stay: this.stayClicked } } };
    }
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:sign-in-cover */')) {
      this.coverReads += 1;
      return { id: 'op', state: 'succeeded', result: { type: 'object', value: this.cover.length > 1 ? this.cover.shift()! : (this.cover[0] ?? { covered: false }) } };
    }
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:describe-target */')) {
      const where = JSON.parse(/const where = (.*);/.exec(String(action.script))![1]!) as { selector?: string; x?: number; y?: number };
      return { id: 'op', state: 'succeeded', result: { type: 'object', value: this.targets.get(where.selector ?? `${where.x},${where.y}`) ?? null } };
    }
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:page-digest */')) {
      this.digestReads += 1;
      const h = this.digests.length > 1 ? this.digests.shift()! : (this.digests[0] ?? null);
      // With the place (E54.2) when the script asks for it.
      // E58.27: a test may script the page read by read (`places`, the last one repeats); otherwise the fields below.
      const at = this.places.length > 1 ? this.places.shift()! : (this.places[0] ?? {});
      const news = String(action.script).includes(', n: (() =>') ? { n: { dl: at.dialogName ?? this.dialogName, al: at.alert ?? this.alert } } : {};
      const place = String(action.script).includes('location.href.slice') ? { u: at.url ?? this.url, t: at.title ?? this.snapshot.title ?? 'Page', d: at.dialogs ?? this.dialogs, ...news } : {};
      return { id: 'op', state: 'succeeded', result: { type: 'object', value: h === null ? null : { h, ...place } } };
    }
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:surface-elements */')) return { id: 'op', state: 'succeeded', result: { type: 'object', value: this.surface } };
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:surface-snapshot */')) return { id: 'op', state: 'succeeded', result: { type: 'object', value: { url: this.url, title: this.snapshot.title ?? '', text: this.snapshot.text ?? '', frames: this.snapshot.frames ?? [] } } };
    if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:surface-describe */')) {
      const where = JSON.parse(/const where = (.*);/.exec(String(action.script))![1]!) as { selector?: string; x?: number; y?: number };
      const hit = this.surface.find((e) => (where.selector ? e.selector === where.selector || (e.selectors as string[] | undefined)?.includes(where.selector) : e.at === `${where.x},${where.y}`));
      return { id: 'op', state: 'succeeded', result: { type: 'object', value: hit ?? null } };
    }
    this.actions.push(action);
    const started = this.startsDownloads.length ? { downloads_started: this.startsDownloads.splice(0) } : {};
    if (this.failNext) {
      const f = this.failNext;
      this.failNext = null;
      return { id: 'op', state: f.state, error: f.error, ...started };
    }
    if (action.type === 'tabs') return { id: 'op', state: 'succeeded', result: this.results.get('tabs') ?? { tabs: [{ id: 1, active: true, url: this.url, title: 'Page' }] }, ...started };
    return { id: 'op', state: 'succeeded', result: this.results.get(String(action.type)) ?? {}, ...started };
  }
  async typeSecret(opts: { handoffId: string; selector: string }): Promise<ActionOp> {
    this.actions.push({ type: 'type_secret', handoff_id: opts.handoffId, selector: opts.selector });
    return { id: 'op', ...this.secretOp };
  }
  /** How many screenshots were taken (E54.3). */
  captures = 0;
  /** The options of each capture (E55.1): `{ deep: true }` in the inspector mode, nothing otherwise. */
  captureOptions: ({ deep?: boolean } | undefined)[] = [];
  /** The marks the next captures return (E55.1); none by default. */
  marks: ScreenView['marks'] = [];
  async capture(screen: Screen, opts?: { deep?: boolean }): Promise<ScreenView> {
    this.captures += 1;
    this.captureOptions.push(opts);
    return { screen, dataUrl: 'data:image/jpeg;base64,AAAA', width: 800, height: 600, url: this.url, title: 'Page', marks: this.marks };
  }
  async captureTrace(): Promise<TraceShot> {
    return { bytes: Buffer.from('x'), contentType: 'image/jpeg', masked: 0 };
  }
}

export interface FakeBrowserRunOptions extends FakeRunOptions<BrowserExt> {
  browser?: FakeBrowser;
  allowedDomains?: string[];
  confirmRisky?: boolean;
  memory?: Partial<BrowserMemory>;
}

/** A browser context over the fakes: the fake run, a fake browser, the site list and the two gates ready. */
export function fakeBrowserRun(options: FakeBrowserRunOptions = {}): FakeRun<BrowserExt> & { ctx: BrowserContext; browser: FakeBrowser; gates: [typeof siteGate, typeof riskGate] } {
  const browser = options.browser ?? new FakeBrowser();
  const allowed = options.allowedDomains ?? [];
  const ext: BrowserExt = {
    browser,
    sites: { allowed: (url) => domainAllowed(url, allowed), text: allowed.join(', ') },
    state: { labels: new Map(), marks: new Map(), view: null },
    shotWindow: new ScreenshotWindow(2, 5),
    observationChars: 4_000,
    settleDelaysMs: [0, 0, 0, 0],
    confirmRisky: () => options.confirmRisky ?? false,
    sensitiveParams: () => [],
    masking: NO_MASKING,
    hooks: {},
    outputs: null,
  };
  const run = fakeRun<BrowserExt>({ ...options, ext });
  return { ...run, ctx: run.ctx as BrowserContext, browser, gates: [siteGate, riskGate] };
}
