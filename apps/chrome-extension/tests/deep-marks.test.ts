// @vitest-environment jsdom
//
// The inspector marks (E55.1, #1105): elements inside open shadow roots and same-origin frames get marks with deep selectors
// (`host >>> inner`) and boxes in the tab's viewport; a cross-origin frame is one mark with its origin; a covered element is not
// marked; and the selector actions (click, type, text, wait_for) act on a deep selector. The basic marks are not changed by any of it.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { handleRequest, installDeepQuery, pageClickPoint, pageInspectorMarks, pageMarks, type BridgeRequest } from '../src/remote';

type Box = { left: number; top: number; width: number; height: number };
const boxes = new WeakMap<Element, Box>();
/** Each tree's hit test: what a point (in that tree's own viewport) lands on, topmost last. */
const layers = new Map<Document | ShadowRoot, Array<[Element, Box]>>();

function place(el: Element, b: Box, tree: Document | ShadowRoot = el.getRootNode() as Document | ShadowRoot) {
  boxes.set(el, b);
  const list = layers.get(tree) ?? [];
  list.push([el, b]);
  layers.set(tree, list);
}
function hit(tree: Document | ShadowRoot, x: number, y: number): Element | null {
  let found: Element | null = null;
  for (const [el, b] of layers.get(tree) ?? []) if (x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height) found = el;
  return found;
}
function hitTestable(tree: Document | ShadowRoot) {
  (tree as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = (x, y) => hit(tree, x, y);
}

/** jsdom has no layout: each window's elements get the boxes a test places, and an unset opacity reads as 1 (as in Chrome). */
function withLayout(win: Window & typeof globalThis) {
  win.Element.prototype.getBoundingClientRect = function (this: Element) {
    const b = boxes.get(this) ?? { left: 0, top: 0, width: 0, height: 0 };
    return new DOMRect(b.left, b.top, b.width, b.height);
  };
  win.Element.prototype.scrollIntoView = () => undefined;
  const computed = win.getComputedStyle.bind(win);
  win.getComputedStyle = ((el: Element) =>
    new Proxy(computed(el), { get: (t, k) => (k === 'opacity' ? t.opacity || '1' : Reflect.get(t, k)) })) as typeof win.getComputedStyle;
}
const original = { rect: Element.prototype.getBoundingClientRect, scroll: Element.prototype.scrollIntoView, style: window.getComputedStyle };

beforeEach(() => {
  document.body.innerHTML = '';
  layers.clear();
  delete (globalThis as Record<string, unknown>).__hexactraDeep;
  Element.prototype.getBoundingClientRect = original.rect;
  Element.prototype.scrollIntoView = original.scroll;
  window.getComputedStyle = original.style;
  withLayout(window);
  hitTestable(document);
});

/** A page with a web component (an open shadow root with a Send button) and a same-origin frame with an email field. */
function page() {
  const header = document.createElement('button');
  header.id = 'menu';
  header.textContent = 'Menu';
  document.body.appendChild(header);
  place(header, { left: 10, top: 10, width: 60, height: 30 });

  const host = document.createElement('mw-composer');
  document.body.appendChild(host);
  place(host, { left: 100, top: 500, width: 400, height: 60 });
  const root = host.attachShadow({ mode: 'open' });
  hitTestable(root);
  const send = document.createElement('button');
  send.setAttribute('aria-label', 'Send message');
  root.appendChild(send);
  place(send, { left: 440, top: 510, width: 40, height: 40 }, root);

  const frame = document.createElement('iframe');
  frame.id = 'signin';
  document.body.appendChild(frame);
  place(frame, { left: 600, top: 100, width: 300, height: 200 });
  const doc = frame.contentDocument!;
  withLayout(frame.contentWindow as Window & typeof globalThis);
  hitTestable(doc);
  const email = doc.createElement('input');
  email.name = 'email';
  email.placeholder = 'Email';
  doc.body.appendChild(email);
  place(email, { left: 20, top: 30, width: 200, height: 24 }, doc);
  return { header, host, send, frame, email };
}

describe('pageInspectorMarks', () => {
  it('marks a shadow-root button and a same-origin frame field with deep selectors and tab-viewport boxes', () => {
    page();
    const r = pageInspectorMarks(120, 'hx-marks', false);
    const send = r.marks.find((m) => m.text === 'Send message');
    expect(send).toMatchObject({ selector: 'body > mw-composer >>> button[aria-label="Send message"]', shadow: true, x: 440, y: 510, w: 40, h: 40 });
    const email = r.marks.find((m) => m.text === 'Email');
    expect(email).toMatchObject({ selector: '#signin >>> input[name="email"]', frame: 'same', x: 620, y: 130, w: 200, h: 24 });
    expect(r.marks.some((m) => m.tag === 'iframe')).toBe(false);
    expect(r.coverage).toMatchObject({ marks: r.marks.length, capped: false, shadowRoots: 1, frames: 1, crossFrames: 0 });
    document.getElementById('hx-marks')?.remove();
  });

  it('keeps a cross-origin frame as one mark with its origin', () => {
    const frame = document.createElement('iframe');
    frame.src = 'https://pay.example.test/checkout';
    Object.defineProperty(frame, 'contentDocument', { get: () => null });
    document.body.appendChild(frame);
    place(frame, { left: 50, top: 50, width: 300, height: 300 });
    const r = pageInspectorMarks(120, 'hx-marks', false);
    expect(r.marks).toEqual([expect.objectContaining({ tag: 'iframe', frame: 'https://pay.example.test', x: 50, y: 50 })]);
    expect(r.coverage.crossFrames).toBe(1);
  });

  it('does not mark a shadow element covered in its own tree, nor one whose host is covered in the tab', () => {
    const { host, send } = page();
    const root = host.shadowRoot!;
    const cover = document.createElement('div');
    root.appendChild(cover);
    place(cover, { left: 430, top: 500, width: 60, height: 60 }, root);
    expect(pageInspectorMarks(120, 'hx-marks', false).marks.some((m) => m.text === 'Send message')).toBe(false);
    // The cover gone, a dialog over the whole host in the tab hides it too.
    layers.set(root, [[send, boxes.get(send)!]]);
    const dialog = document.createElement('div');
    document.body.appendChild(dialog);
    place(dialog, { left: 0, top: 400, width: 1024, height: 300 });
    expect(pageInspectorMarks(120, 'hx-marks', false).marks.some((m) => m.text === 'Send message')).toBe(false);
  });

  it('says when the marks were capped', () => {
    for (let i = 0; i < 5; i++) {
      const b = document.createElement('button');
      b.textContent = `B${i}`;
      document.body.appendChild(b);
      place(b, { left: 10 + i * 50, top: 10, width: 40, height: 20 });
    }
    const r = pageInspectorMarks(3, 'hx-marks', false);
    expect(r.marks).toHaveLength(3);
    expect(r.coverage.capped).toBe(true);
  });

  it('leaves the basic marks as they were: no shadow or frame elements, no coverage', () => {
    page();
    const r = pageMarks(120, 'hx-marks', false) as { marks: Record<string, unknown>[] } & Record<string, unknown>;
    expect(r.marks.some((m) => m.text === 'Send message' || m.text === 'Email')).toBe(false);
    expect('coverage' in r).toBe(false);
  });
});

describe('deep selectors', () => {
  it('resolve through shadow roots and same-origin frames, and not past a cross-origin frame or a plain element', () => {
    const { send, email } = page();
    installDeepQuery();
    const deep = (globalThis as unknown as { __hexactraDeep: (s: string) => Element | null }).__hexactraDeep;
    expect(deep('mw-composer >>> button[aria-label="Send message"]')).toBe(send);
    expect(deep('#signin >>> input[name="email"]')).toBe(email);
    expect(deep('#menu >>> span')).toBeNull();
    expect(deep('mw-composer >>> ###')).toBeNull();
  });

  it('give a click point in the tab viewport for a frame element, hit-tested in the frame', () => {
    page();
    installDeepQuery();
    expect(pageClickPoint('#signin >>> input[name="email"]')).toEqual({ point: { x: 720, y: 142 }, disabled: false });
    expect(pageClickPoint('mw-composer >>> button[aria-label="Send message"]')).toMatchObject({ point: { x: 460, y: 530 } });
  });
});

describe('the selector actions with a deep selector', () => {
  const tab = { id: 1, windowId: 10, url: 'https://example.test/chat', title: 'Chat', active: true, status: 'complete' };
  let clicks: Array<{ x: number; y: number }>;
  beforeEach(() => {
    resetCdp();
    clicks = [];
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'ext', lastError: undefined },
      tabs: { get: vi.fn(async () => tab), query: vi.fn(async () => [tab]), update: vi.fn(async () => tab), onUpdated: { addListener: vi.fn(), removeListener: vi.fn() } },
      scripting: { executeScript: vi.fn(async ({ func, args }: { func: (...a: unknown[]) => unknown; args?: unknown[] }) => [{ result: await func(...(args ?? [])) }]) },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand: vi.fn(async (_t: unknown, method: string, params?: Record<string, unknown>) => {
          if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') clicks.push({ x: Number(params.x), y: Number(params.y) });
          return {};
        }),
        onDetach: { addListener: vi.fn() },
        onEvent: { addListener: vi.fn() },
      },
    };
  });
  // A deadline in the future (an absolute time): a trusted typing paces its keys (E59.10), so it is not answered at once.
  const req = (action: Record<string, unknown>): BridgeRequest => ({ type: 'request', id: 'r1', action: action as never, deadline_ms: Date.now() + 10_000 });

  it('click puts the resolver in the frame first, then clicks the shadow button with real input', async () => {
    page();
    const r = await handleRequest(req({ type: 'click', selector: 'mw-composer >>> button[aria-label="Send message"]' }));
    expect(r).toMatchObject({ ok: true, result: { method: 'pointer', x: 460, y: 530 } });
    expect(clicks).toEqual([{ x: 460, y: 530 }]);
    const funcs = vi.mocked((globalThis as unknown as { chrome: { scripting: { executeScript: (a: { func: unknown }) => unknown } } }).chrome.scripting.executeScript).mock.calls.map((c) => (c[0] as { func: { name: string } }).func.name);
    expect(funcs.slice(0, 2)).toEqual(['installDeepQuery', 'pageClickPoint']);
  });

  it('type fills the field in the frame, and text and wait_for find it', async () => {
    const { email } = page();
    const typed = await handleRequest(req({ type: 'type', selector: '#signin >>> input[name="email"]', text: 'a' }));
    expect(typed).toMatchObject({ ok: true });
    expect(email.value).toBe('a');
    expect(await handleRequest(req({ type: 'wait_for', selector: '#signin >>> input[name="email"]', timeout_ms: 100 }))).toMatchObject({ ok: true });
    expect(await handleRequest(req({ type: 'text', selector: 'mw-composer >>> button[aria-label="Send message"]' }))).toMatchObject({ ok: true });
  });

  it('a plain selector does not put the resolver in the frame', async () => {
    page();
    await handleRequest(req({ type: 'click', selector: '#menu' }));
    const funcs = vi.mocked((globalThis as unknown as { chrome: { scripting: { executeScript: (a: { func: unknown }) => unknown } } }).chrome.scripting.executeScript).mock.calls.map((c) => (c[0] as { func: { name: string } }).func.name);
    expect(funcs).not.toContain('installDeepQuery');
  });

  it('a screenshot with deep marks returns the deep marks and their coverage; without deep, neither', async () => {
    page();
    const deep = await handleRequest(req({ type: 'screenshot', marks: true, deep: true }));
    expect(deep).toMatchObject({ ok: true, result: { coverage: { shadowRoots: 1, frames: 1 } } });
    expect((deep as { result: { marks: { text: string }[] } }).result.marks.some((m) => m.text === 'Send message')).toBe(true);
    const plain = await handleRequest(req({ type: 'screenshot', marks: true }));
    expect((plain as { result: Record<string, unknown> }).result.coverage).toBeUndefined();
  });
});

describe('the inspector marks name an element the way Chrome does (E55.2)', () => {
  const mark = (html: string, box: Box = { left: 10, top: 10, width: 100, height: 30 }) => {
    document.body.innerHTML = html;
    for (const el of Array.from(document.querySelectorAll('[data-mark]'))) place(el, box);
    return pageInspectorMarks(120, 'hx-marks', false);
  };

  it('names an icon button from aria-labelledby, an icon title or an inner image', () => {
    expect(mark('<span id="t1">Send message</span><button data-mark aria-labelledby="t1"><svg></svg></button>').marks[0]).toMatchObject({ name: 'Send message', role: 'button' });
    expect(mark('<button data-mark><svg><title>Attach a file</title></svg></button>').marks[0]).toMatchObject({ name: 'Attach a file' });
    expect(mark('<a data-mark href="/home"><img alt="Home"></a>').marks[0]).toMatchObject({ name: 'Home', role: 'link' });
  });

  it('names a field from its label, and lists its type, placeholder and state', () => {
    const r = mark('<label for="to">To</label><input data-mark id="to" type="email" placeholder="Name, phone number, or email" required>');
    expect(r.marks[0]).toMatchObject({ name: 'To', role: 'textbox', type: 'email', placeholder: 'Name, phone number, or email', state: ['required'] });
    const box = mark('<input data-mark type="checkbox" aria-label="Remember me" checked>').marks[0];
    expect(box).toMatchObject({ name: 'Remember me', role: 'checkbox', state: ['checked'] });
    expect(mark('<div data-mark role="button" aria-expanded="false" aria-disabled="true">More</div>').marks[0]).toMatchObject({ role: 'button', state: ['collapsed', 'disabled'] });
  });

  it('never names a field from its value next to a masked picture', () => {
    const r = mark('<input data-mark type="text" value="4242 4242 4242 4242">');
    expect(r.marks[0]!.name).toBeUndefined();
    const hidden = (() => {
      document.body.innerHTML = '<input data-mark type="text" value="secret">';
      place(document.querySelector('[data-mark]')!, { left: 10, top: 10, width: 100, height: 30 });
      return pageInspectorMarks(120, 'hx-marks', true);
    })();
    expect(JSON.stringify(hidden.marks)).not.toContain('secret');
  });

  it('tags an unnamed mark for the accessibility tree and counts it', () => {
    const r = mark('<button data-mark></button>');
    expect(r.marks[0]!.name).toBeUndefined();
    expect(r.coverage.unnamed).toBe(1);
    expect(document.querySelector('[data-hexactra-mark="1"]')).not.toBeNull();
  });
});

describe('a deep screenshot names the unnamed marks from Chrome\'s accessibility tree (E55.2)', () => {
  const tab = { id: 1, windowId: 10, url: 'https://example.test/', title: 'Example', active: true, status: 'complete' };
  const req = (action: Record<string, unknown>): BridgeRequest => ({ type: 'request', id: 'r1', action: action as never, deadline_ms: Date.now() + 10_000 });
  let commands: string[];
  function chromeWith(ax: (objectId: string) => unknown) {
    commands = [];
    resetCdp();
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'ext', lastError: undefined },
      tabs: { get: vi.fn(async () => tab), query: vi.fn(async () => [tab]), update: vi.fn(async () => tab), onUpdated: { addListener: vi.fn(), removeListener: vi.fn() } },
      scripting: { executeScript: vi.fn(async ({ func, args }: { func: (...a: unknown[]) => unknown; args?: unknown[] }) => [{ result: await func(...(args ?? [])) }]) },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        onDetach: { addListener: vi.fn() },
        onEvent: { addListener: vi.fn() },
        sendCommand: vi.fn(async (_t: unknown, method: string, params?: Record<string, unknown>) => {
          commands.push(method);
          if (method === 'Page.captureScreenshot') return { data: 'Q0RQ' };
          if (method === 'Runtime.evaluate') return { result: { objectId: 'list-1' } };
          if (method === 'Runtime.getProperties') return { result: [{ name: '0', value: { objectId: 'el-1' } }, { name: 'length', value: {} }] };
          if (method === 'Accessibility.getPartialAXTree') return ax(String(params?.objectId));
          return {};
        }),
      },
    };
  }

  it('merges Chrome\'s name and role, counts it, and removes the tags', async () => {
    chromeWith(() => ({ nodes: [{ ignored: false, role: { value: 'button' }, name: { value: 'Send message' } }] }));
    document.body.innerHTML = '<div id="send" data-mark></div>';
    const el = document.getElementById('send')!;
    el.setAttribute('tabindex', '0');
    place(el, { left: 10, top: 10, width: 40, height: 40 });
    const r = await handleRequest(req({ type: 'screenshot', marks: true, deep: true }));
    expect(r).toMatchObject({ ok: true, result: { marks: [{ n: 1, name: 'Send message', role: 'button' }], coverage: { namedByChrome: 1, unnamed: 0 } } });
    expect(commands).toContain('Accessibility.getPartialAXTree');
    expect(commands.filter((c) => /\.enable$/.test(c))).toEqual([]);
    expect(document.querySelector('[data-hexactra-mark]')).toBeNull();
  });

  it('keeps the page\'s names when Chrome has none, and asks nothing when every mark is named', async () => {
    chromeWith(() => {
      throw new Error('no node');
    });
    document.body.innerHTML = '<button id="a" data-mark></button>';
    place(document.getElementById('a')!, { left: 10, top: 10, width: 40, height: 40 });
    const r = await handleRequest(req({ type: 'screenshot', marks: true, deep: true }));
    expect(r.ok).toBe(true);
    expect((r as { result: { marks: { name?: string }[] } }).result.marks[0]!.name).toBeUndefined();
    chromeWith(() => ({ nodes: [] }));
    document.body.innerHTML = '<button id="b" data-mark>Pay</button>';
    place(document.getElementById('b')!, { left: 10, top: 10, width: 40, height: 40 });
    await handleRequest(req({ type: 'screenshot', marks: true, deep: true }));
    expect(commands).not.toContain('Accessibility.getPartialAXTree');
  });
});

describe('inspect: what is at this point (E55.3)', () => {
  const tab = { id: 1, windowId: 10, url: 'https://example.test/chat', title: 'Chat', active: true, status: 'complete' };
  let clicks: Array<{ x: number; y: number }>;
  let funcs: string[];
  beforeEach(() => {
    resetCdp();
    clicks = [];
    funcs = [];
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'ext', lastError: undefined },
      tabs: { get: vi.fn(async () => tab), query: vi.fn(async () => [tab]), update: vi.fn(async () => tab), onUpdated: { addListener: vi.fn(), removeListener: vi.fn() } },
      scripting: {
        executeScript: vi.fn(async ({ func, args }: { func: (...a: unknown[]) => unknown; args?: unknown[] }) => {
          funcs.push(func.name);
          return [{ result: await func(...(args ?? [])) }];
        }),
      },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        onDetach: { addListener: vi.fn() },
        onEvent: { addListener: vi.fn() },
        sendCommand: vi.fn(async (_t: unknown, method: string, params?: Record<string, unknown>) => {
          if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') clicks.push({ x: Number(params.x), y: Number(params.y) });
          if (method === 'Runtime.evaluate') return { result: { objectId: 'list' } };
          if (method === 'Runtime.getProperties') return { result: [{ name: '0', value: { objectId: 'el' } }] };
          if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ role: { value: 'button' }, name: { value: 'Attach a file' } }] };
          return {};
        }),
      },
    };
  });
  const req = (action: Record<string, unknown>): BridgeRequest => ({ type: 'request', id: 'r1', action: action as never, deadline_ms: Date.now() + 10_000 });
  const inspect = async (x: number, y: number) => ((await handleRequest(req({ type: 'inspect', x, y }))) as { ok: boolean; result: Record<string, unknown> });

  it('finds a button inside a web component, with its deep selector and name', async () => {
    page();
    const r = await inspect(450, 520);
    expect(r).toMatchObject({ ok: true, result: { found: true, tag: 'button', role: 'button', name: 'Send message', shadow: true, selector: 'body > mw-composer >>> button[aria-label="Send message"]', box: { x: 440, y: 510, w: 40, h: 40 }, clickable: true } });
  });

  it('goes into a same-origin frame, with the box in the tab\'s viewport', async () => {
    page();
    const r = await inspect(700, 140);
    expect(r.result).toMatchObject({ found: true, tag: 'input', type: 'text', placeholder: 'Email', frame: 'same', selector: '#signin >>> input[name="email"]', box: { x: 620, y: 130, w: 200, h: 24 } });
  });

  it('names a cross-origin frame by its origin and goes no further', async () => {
    const frame = document.createElement('iframe');
    frame.src = 'https://pay.example.test/checkout';
    Object.defineProperty(frame, 'contentDocument', { get: () => null });
    document.body.appendChild(frame);
    place(frame, { left: 50, top: 50, width: 300, height: 300 });
    expect((await inspect(100, 100)).result).toMatchObject({ found: true, tag: 'iframe', frame: 'https://pay.example.test' });
  });

  it('climbs from an icon to its button, and asks Chrome\'s accessibility tree for a name the page lacks', async () => {
    document.body.innerHTML = '<button id="att"><span id="icon"></span></button>';
    place(document.getElementById('att')!, { left: 10, top: 10, width: 40, height: 40 });
    place(document.getElementById('icon')!, { left: 20, top: 20, width: 20, height: 20 });
    const r = await inspect(25, 25);
    expect(r.result).toMatchObject({ found: true, tag: 'button', selector: '#att', name: 'Attach a file' });
    expect(document.querySelector('[data-hexactra-mark]')).toBeNull();
    expect((await inspect(900, 700)).result).toEqual({ found: false });
  });

  it('click_at with report says what it hit and clicks; without it, nothing more is read', async () => {
    page();
    const r = await handleRequest(req({ type: 'click_at', x: 450, y: 520, report: true }));
    expect(r).toMatchObject({ ok: true, result: { hit: { tag: 'button', name: 'Send message' } } });
    expect(clicks).toEqual([{ x: 450, y: 520 }]);
    funcs = [];
    const plain = await handleRequest(req({ type: 'click_at', x: 450, y: 520 }));
    expect(plain).toMatchObject({ ok: true, result: {} });
    expect(funcs).toEqual([]);
  });
});
