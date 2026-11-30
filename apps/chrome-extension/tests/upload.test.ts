// @vitest-environment jsdom
//
// Uploads (E57.15, #1149): the extension sets files the host agent staged on a page's file field. These tests run the page
// functions against a real DOM (jsdom) and the mechanisms against a debugger that behaves as the spike saw Chrome behave
// (docs/decisions/agent-files.md, section 7): `DOM.setFileInputFiles` sets only the first file on a single input, drops a name
// Chrome cannot represent, and answers `Not allowed` without file access; the chooser interception does nothing without
// `Page.enable`. Real Chrome is covered by tests/e2e/files-upload.e2e.mjs.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { handleRequest, type BridgeRequest } from '../src/remote';
import { pageFileInput, resetUploads } from '../src/upload';

const STAGING = '/home/node/hexactra-staging/default/3b7c/9f1e';
const staged = (...names: string[]) => names.map((name) => ({ path: `${STAGING}/${name}`, name }));

/** What the fake browser was told, in order. */
let calls: Array<{ method: string; params: Record<string, unknown>; session?: string }>;
let fileAccess: boolean;
/** Names Chrome silently drops (a non-ASCII name in the C locale). */
let dropsNames: Set<string>;
/** What a trusted click at a point does in the page. */
let onClick: (x: number, y: number) => void;
/** Whether the page accepts a file drag (its `dragover` handler calls `preventDefault`). */
let acceptsDrop: boolean;
let pageEnabled: boolean;
let intercepting: boolean;
let nativeDialogs: number;
let objects: Map<string, unknown>;
let backendNodes: Map<number, HTMLInputElement>;
let eventListeners: Array<(source: { tabId?: number; sessionId?: string }, method: string, params?: object) => void>;
/** The tab's out-of-process frames (a frame of another site), by session id once attached: their own Page domain and interception. */
let oopifs: Map<string, { pageEnabled: boolean; intercepting: boolean }>;
let autoAttach: boolean;
let attachedFrames: Set<string>;
let received: Array<{ via: string; names: string[]; trusted: boolean }>;

const methods = () => calls.map((c) => c.method);
const emit = (method: string, params: object, sessionId?: string) => {
  for (const l of [...eventListeners]) l(sessionId === undefined ? { tabId: 1 } : { tabId: 1, sessionId }, method, params);
};

function setFiles(el: HTMLInputElement, names: string[]) {
  const kept = (el.multiple ? names : names.slice(0, 1)).filter((n) => !dropsNames.has(n));
  const list = kept.map((name) => ({ name }));
  Object.defineProperty(el, 'files', { value: list, configurable: true });
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/** A frame of another site opens its file chooser: only that frame's own interception catches it. */
function openChooserInFrame(sessionId: string, el: HTMLInputElement) {
  const f = oopifs.get(sessionId)!;
  if (attachedFrames.has(sessionId) && f.intercepting && f.pageEnabled) {
    const id = backendNodes.size + 100;
    backendNodes.set(id, el);
    emit('Page.fileChooserOpened', { backendNodeId: id, mode: el.multiple ? 'selectMultiple' : 'selectSingle' }, sessionId);
    return;
  }
  nativeDialogs += 1;
}

/** A page opens its file chooser: intercepted (an event), or the native dialog. */
function openChooser(el: HTMLInputElement | null) {
  if (intercepting && pageEnabled) {
    if (el) {
      const id = backendNodes.size + 100;
      backendNodes.set(id, el);
      emit('Page.fileChooserOpened', { backendNodeId: id, mode: el.multiple ? 'selectMultiple' : 'selectSingle' });
    } else {
      emit('Page.fileChooserOpened', { mode: 'selectSingle' });
    }
    return;
  }
  nativeDialogs += 1;
}

function makeChrome() {
  const tab = { id: 1, windowId: 10, url: 'https://forms.example.test/apply', title: 'Apply', active: true, status: 'complete' };
  const remote = (value: unknown) => {
    if (value instanceof Element) {
      const objectId = `obj-${objects.size + 1}`;
      objects.set(objectId, value);
      return { result: { type: 'object', subtype: 'node', objectId } };
    }
    return { result: { type: typeof value, subtype: value === null ? 'null' : undefined, value } };
  };
  return {
    extension: { isAllowedFileSchemeAccess: vi.fn(async () => fileAccess) },
    tabs: { get: vi.fn(async () => tab), query: vi.fn(async () => [tab]), onUpdated: { addListener: vi.fn(), removeListener: vi.fn() } },
    scripting: { executeScript: vi.fn(async ({ func, args }: { func: (...a: unknown[]) => unknown; args: unknown[] }) => [{ result: await func(...args) }]) },
    storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) }, session: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) } },
    declarativeNetRequest: { updateSessionRules: vi.fn(async () => undefined), getSessionRules: vi.fn(async () => []) },
    debugger: {
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      onDetach: { addListener: vi.fn() },
      onEvent: {
        addListener: (l: (typeof eventListeners)[number]) => eventListeners.push(l),
        removeListener: (l: (typeof eventListeners)[number]) => {
          eventListeners = eventListeners.filter((x) => x !== l);
        },
      },
      sendCommand: vi.fn(async (t: { sessionId?: string }, method: string, params: Record<string, unknown> = {}) => {
        calls.push({ method, params, ...(t.sessionId ? { session: t.sessionId } : {}) });
        if (t.sessionId) {
          // A child session: one of the tab's out-of-process frames.
          const f = oopifs.get(t.sessionId);
          if (!f || !attachedFrames.has(t.sessionId)) throw new Error('No session with given id');
          if (method === 'Page.enable') return void (f.pageEnabled = true), {};
          if (method === 'Page.disable') return void (f.pageEnabled = false), {};
          if (method === 'Page.setInterceptFileChooserDialog') return void (f.intercepting = params.enabled === true), {};
        }
        switch (method) {
          case 'Target.setAutoAttach':
            autoAttach = params.autoAttach === true;
            if (autoAttach) {
              for (const sessionId of oopifs.keys()) {
                attachedFrames.add(sessionId);
                emit('Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId: `t-${sessionId}` }, waitingForDebugger: false });
              }
            }
            return {};
          case 'Target.detachFromTarget':
            attachedFrames.delete(String(params.sessionId));
            return {};
          case 'Runtime.evaluate':
            return remote((0, eval)(String(params.expression)));
          case 'Runtime.callFunctionOn': {
            const fn = (0, eval)(`(${String(params.functionDeclaration)})`) as (...a: unknown[]) => unknown;
            const args = (params.arguments as Array<{ value: unknown }>).map((a) => a.value);
            return { result: { value: fn.apply(objects.get(String(params.objectId)), args) } };
          }
          case 'Runtime.releaseObject':
            return {};
          case 'DOM.resolveNode': {
            const el = backendNodes.get(Number(params.backendNodeId));
            return el ? { object: remote(el).result } : Promise.reject(new Error('No node with given id found'));
          }
          case 'DOM.setFileInputFiles': {
            if (!fileAccess) throw new Error('Not allowed');
            const el = (params.objectId ? objects.get(String(params.objectId)) : backendNodes.get(Number(params.backendNodeId))) as HTMLInputElement;
            setFiles(el, (params.files as string[]).map((p) => p.slice(p.lastIndexOf('/') + 1)));
            return {};
          }
          case 'Page.enable':
            pageEnabled = true;
            return {};
          case 'Page.disable':
            pageEnabled = false;
            return {};
          case 'Page.setInterceptFileChooserDialog':
            intercepting = params.enabled === true;
            return {};
          case 'Input.dispatchMouseEvent':
            if (params.type === 'mouseReleased') onClick(Number(params.x), Number(params.y));
            return {};
          case 'Input.dispatchDragEvent': {
            if (!fileAccess) throw new Error('Not allowed');
            const type = String(params.type);
            if (type === 'dragCancel') return {};
            const zone = document.getElementById('zone')!;
            const names = ((params.data as { files: string[] }).files ?? []).map((p) => p.slice(p.lastIndexOf('/') + 1));
            const ev = new Event(type === 'dragEnter' ? 'dragenter' : type === 'dragOver' ? 'dragover' : 'drop', { bubbles: true, cancelable: true });
            Object.defineProperty(ev, 'dataTransfer', { value: { files: names.map((name) => ({ name })) } });
            zone.dispatchEvent(ev);
            return {};
          }
          default:
            throw new Error(`unexpected CDP method ${method}`);
        }
      }),
    },
  };
}

/** jsdom has no layout: every element gets a box, and the hit test answers the element a test names. */
function layout() {
  let hit: Element | null = null;
  Element.prototype.getBoundingClientRect = function () {
    return { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30, x: 10, y: 10, toJSON: () => ({}) } as DOMRect;
  };
  Element.prototype.scrollIntoView = () => undefined;
  const at = () => hit;
  (document as unknown as { elementFromPoint: unknown }).elementFromPoint = at;
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  return (el: Element | null) => {
    hit = el;
  };
}

let hitIs: (el: Element | null) => void;

function page(html: string) {
  document.body.innerHTML = html;
  for (const input of Array.from(document.querySelectorAll('input[type=file]'))) {
    input.addEventListener('change', (e) => received.push({ via: (input as HTMLElement).id, names: Array.from((input as HTMLInputElement).files ?? []).map((f) => f.name), trusted: e.isTrusted }));
  }
}

let n = 0;
async function act(action: Record<string, unknown>) {
  const req = { type: 'request', id: `r${++n}`, action, deadline_ms: Date.now() + 30_000 } as unknown as BridgeRequest;
  return handleRequest(req);
}
const upload = (target: Record<string, unknown>, ...names: string[]) => act({ type: 'upload_set', target, files: staged(...names) });

beforeEach(() => {
  calls = [];
  fileAccess = true;
  dropsNames = new Set();
  acceptsDrop = false;
  pageEnabled = false;
  intercepting = false;
  nativeDialogs = 0;
  objects = new Map();
  backendNodes = new Map();
  eventListeners = [];
  oopifs = new Map();
  autoAttach = false;
  attachedFrames = new Set();
  received = [];
  onClick = () => undefined;
  resetCdp();
  resetUploads();
  hitIs = layout();
  (globalThis as unknown as { chrome: unknown }).chrome = makeChrome();
});

describe('which file input a target is or controls', () => {
  it('the input itself, visible or hidden', () => {
    page('<input type="file" id="f1"><input type="file" id="hidden" style="display:none">');
    expect(pageFileInput({ selector: '#f1' })?.id).toBe('f1');
    expect(pageFileInput({ selector: '#hidden' })?.id).toBe('hidden');
  });

  it('the control of a label, by `for` or by wrapping', () => {
    page('<label id="l1" for="a">CV</label><input type="file" id="a"><label id="l2"><span id="inner">Photo</span><input type="file" id="b"></label>');
    expect(pageFileInput({ selector: '#l1' })?.id).toBe('a');
    expect(pageFileInput({ selector: '#l2' })?.id).toBe('b');
    // A click lands on what is inside the label.
    expect(pageFileInput({ selector: '#inner' })?.id).toBe('b');
  });

  it('a styled button: one that wraps its input, one that names it, one that shares its form', () => {
    page(
      '<div id="wrap" role="button">Choose<input type="file" id="w" hidden></div>' +
        '<button id="named" aria-controls="n">Browse</button><input type="file" id="n" hidden>' +
        '<form><button type="button" id="inform">Attach</button><input type="text"><input type="file" id="fm" hidden></form>',
    );
    expect(pageFileInput({ selector: '#wrap' })?.id).toBe('w');
    expect(pageFileInput({ selector: '#named' })?.id).toBe('n');
    expect(pageFileInput({ selector: '#inform' })?.id).toBe('fm');
  });

  it('nothing when the page leaves a choice: two inputs in the form, or a button with no tie to an input', () => {
    page('<form><button type="button" id="two">Attach</button><input type="file" id="x"><input type="file" id="y"></form><button id="loose">Upload</button><input type="file" id="z">');
    expect(pageFileInput({ selector: '#two' })).toBeNull();
    expect(pageFileInput({ selector: '#loose' })).toBeNull();
    expect(pageFileInput({ selector: '#missing' })).toBeNull();
    expect(pageFileInput({ selector: 'not a [valid' })).toBeNull();
  });

  it('inside an open shadow root: by deep selector, and the single input of the root for its button', () => {
    page('<div id="host"></div>');
    const root = document.getElementById('host')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<button id="pick">Pick</button><input type="file" id="s" hidden>';
    expect(pageFileInput({ selector: '#host >>> #s' })?.id).toBe('s');
    expect(pageFileInput({ selector: '#host >>> #pick' })?.id).toBe('s');
    // A closed root does not resolve.
    page('<div id="closed"></div>');
    document.getElementById('closed')!.attachShadow({ mode: 'closed' }).innerHTML = '<input type="file" id="c">';
    expect(pageFileInput({ selector: '#closed >>> #c' })).toBeNull();
  });

  it('inside a same-origin frame, by deep selector', () => {
    page('<iframe id="frame"></iframe>');
    const doc = (document.getElementById('frame') as HTMLIFrameElement).contentDocument!;
    doc.body.innerHTML = '<label id="fl" for="fi">Scan</label><input type="file" id="fi">';
    expect(pageFileInput({ selector: '#frame >>> #fi' })?.id).toBe('fi');
    expect(pageFileInput({ selector: '#frame >>> #fl' })?.id).toBe('fi');
    expect(pageFileInput({ selector: '#frame >>> #nope' })).toBeNull();
  });

  it('by position: what is under the point, followed into a shadow root', () => {
    page('<label id="lp" for="p">Upload</label><input type="file" id="p"><div id="host"></div>');
    hitIs(document.getElementById('lp'));
    expect(pageFileInput({ x: 20, y: 20 })?.id).toBe('p');
    const root = document.getElementById('host')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="file" id="deep">';
    (root as unknown as { elementFromPoint: unknown }).elementFromPoint = () => root.getElementById('deep');
    hitIs(document.getElementById('host'));
    expect(pageFileInput({ x: 20, y: 20 })?.id).toBe('deep');
    hitIs(null);
    expect(pageFileInput({ x: 20, y: 20 })).toBeNull();
  });
});

describe('mechanism `input`', () => {
  it('sets the file through the debugger and reads the field back; no click, no domain', async () => {
    page('<input type="file" id="f1" accept=".pdf, image/*">');
    const r = await upload({ selector: '#f1' }, 'cv.pdf');
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ set: 1, mechanism: 'input', verified: true, field_accepts: '.pdf, image/*' });
    expect(received).toEqual([{ via: 'f1', names: ['cv.pdf'], trusted: false }]);
    const set = calls.find((c) => c.method === 'DOM.setFileInputFiles')!;
    expect(set.params.files).toEqual([`${STAGING}/cv.pdf`]);
    expect(methods()).not.toContain('Page.enable');
    expect(methods()).not.toContain('Input.dispatchMouseEvent');
    expect(methods()).not.toContain('DOM.getDocument');
  });

  it('reports no accept when the field has none', async () => {
    page('<input type="file" id="f1">');
    const r = await upload({ selector: '#f1' }, 'cv.pdf');
    expect(r.result).toEqual({ set: 1, mechanism: 'input', verified: true });
  });

  it('several files on a `multiple` field arrive in order', async () => {
    page('<input type="file" id="fm" multiple>');
    const r = await upload({ selector: '#fm' }, 'b.txt', 'a.txt', 'c.txt');
    expect(r.result).toEqual({ set: 3, mechanism: 'input', verified: true });
    expect(received[0]!.names).toEqual(['b.txt', 'a.txt', 'c.txt']);
  });

  it('two files on a single field are refused before anything is set (Chrome would set the first and say nothing)', async () => {
    page('<input type="file" id="f1">');
    const r = await upload({ selector: '#f1' }, 'a.txt', 'b.txt');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^FIELD_SINGLE: /);
    expect(methods()).not.toContain('DOM.setFileInputFiles');
    expect(received).toEqual([]);
  });

  it('a disabled field is refused, also inside a disabled fieldset', async () => {
    page('<input type="file" id="off" disabled><fieldset disabled><input type="file" id="inset"></fieldset>');
    for (const selector of ['#off', '#inset']) {
      const r = await upload({ selector }, 'a.txt');
      expect(r.error).toMatch(/^FIELD_DISABLED: /);
    }
    expect(methods()).not.toContain('DOM.setFileInputFiles');
  });

  it('a file Chrome dropped without an error is FILES_NOT_SET', async () => {
    page('<input type="file" id="fm" multiple>');
    dropsNames.add('año.csv');
    const r = await upload({ selector: '#fm' }, 'año.csv', 'plain.csv');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^FILES_NOT_SET: the field holds 1 of the 2 file\(s\)/);
  });

  it('a page that empties its field in its own change handler still counts: the names are read when the page hears them', async () => {
    page('<input type="file" id="f1">');
    const el = document.getElementById('f1') as HTMLInputElement;
    el.addEventListener('change', () => Object.defineProperty(el, 'files', { value: [], configurable: true }));
    const r = await upload({ selector: '#f1' }, 'cv.pdf');
    expect(r.result).toEqual({ set: 1, mechanism: 'input', verified: true });
  });

  it('the label and the styled button of a hidden input use the input, not a click', async () => {
    page('<label id="l" for="h">Attach</label><input type="file" id="h" hidden>');
    const r = await upload({ selector: '#l' }, 'cv.pdf');
    expect(r.result).toMatchObject({ set: 1, mechanism: 'input' });
    expect(methods()).not.toContain('Input.dispatchMouseEvent');
  });

  it('never answers with a staged path, in a result or an error', async () => {
    page('<input type="file" id="f1"><input type="file" id="fm" multiple>');
    dropsNames.add('x.bin');
    const answers = [await upload({ selector: '#f1' }, 'cv.pdf'), await upload({ selector: '#f1' }, 'a', 'b'), await upload({ selector: '#fm' }, 'x.bin'), await upload({ selector: '#gone' }, 'a')];
    for (const a of answers) expect(JSON.stringify(a)).not.toContain('staging');
  });
});

describe('mechanism `chooser` (a page that opens its chooser from script)', () => {
  function scripted(multiple = false) {
    page('<button id="scripted">Upload</button>');
    hitIs(document.getElementById('scripted'));
    const made: HTMLInputElement[] = [];
    onClick = () => {
      // An input that is never in the document.
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = multiple;
      input.addEventListener('change', (e) => received.push({ via: 'scripted', names: Array.from(input.files ?? []).map((f) => f.name), trusted: e.isTrusted }));
      made.push(input);
      openChooser(input);
    };
    return made;
  }

  it('clicks with the chooser intercepted, sets the files on the node Chrome names, and leaves no domain enabled', async () => {
    scripted();
    const r = await upload({ selector: '#scripted' }, 'cv.pdf');
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ set: 1, mechanism: 'chooser', verified: true });
    expect(received).toEqual([{ via: 'scripted', names: ['cv.pdf'], trusted: false }]);
    expect(nativeDialogs).toBe(0);
    const order = methods().filter((m) => m.startsWith('Page.') || m === 'DOM.setFileInputFiles');
    expect(order).toEqual(['Page.enable', 'Page.setInterceptFileChooserDialog', 'DOM.setFileInputFiles', 'Page.setInterceptFileChooserDialog', 'Page.disable']);
    expect(pageEnabled).toBe(false);
    expect(intercepting).toBe(false);
  });

  it('two files for a single chooser are FIELD_SINGLE, and the domain is still disabled', async () => {
    scripted(false);
    const r = await upload({ selector: '#scripted' }, 'a.txt', 'b.txt');
    expect(r.error).toMatch(/^FIELD_SINGLE: /);
    expect(methods()).not.toContain('DOM.setFileInputFiles');
    expect(pageEnabled).toBe(false);
    expect(intercepting).toBe(false);
  });

  it('several files for a multiple chooser arrive in order', async () => {
    scripted(true);
    const r = await upload({ x: 30, y: 20 }, 'one.txt', 'two.txt');
    expect(r.result).toEqual({ set: 2, mechanism: 'chooser', verified: true });
    expect(received[0]!.names).toEqual(['one.txt', 'two.txt']);
  });

  it('a page that calls showOpenFilePicker: interception goes off, the click is repeated and the native dialog is asked for', async () => {
    page('<button id="picker">Open</button>');
    hitIs(document.getElementById('picker'));
    onClick = () => openChooser(null);
    const r = await upload({ selector: '#picker' }, 'cv.pdf');
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ native_chooser: true, reason: 'picker' });
    // The second click came after interception was switched off: the native dialog opened once.
    expect(nativeDialogs).toBe(1);
    expect(pageEnabled).toBe(false);
    // Nothing to read back: the page has no file input.
    const check = await act({ type: 'upload_check', names: ['cv.pdf'] });
    expect(check.result).toEqual({ set: 1, verified: false });
  });

  it('a picker page takes one file per upload', async () => {
    page('<button id="picker">Open</button>');
    hitIs(document.getElementById('picker'));
    onClick = () => openChooser(null);
    const r = await upload({ selector: '#picker' }, 'a.txt', 'b.txt');
    expect(r.error).toMatch(/^FIELD_SINGLE: this page opens the system file dialog/);
    expect(nativeDialogs).toBe(0);
  });
});

describe('mechanism `chooser` in a frame of another site (an out-of-process frame, #1151)', () => {
  /** A frame of another site whose input is clicked at the point: its chooser is its own target's, not the tab's. */
  function crossSiteFrame(multiple = false) {
    // jsdom has no out-of-process frame: the frame's box stands for it, and the click there is the frame's.
    page('<div id="other" title="a frame of another site"></div>');
    hitIs(document.getElementById('other'));
    oopifs.set('frame-1', { pageEnabled: false, intercepting: false });
    onClick = () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = multiple;
      input.addEventListener('change', (e) => received.push({ via: 'framed', names: Array.from(input.files ?? []).map((f) => f.name), trusted: e.isTrusted }));
      openChooserInFrame('frame-1', input);
    };
  }

  it('intercepts the frame\'s chooser too, answers it on the frame\'s session, and leaves nothing enabled or attached', async () => {
    crossSiteFrame();
    const r = await upload({ selector: '#other' }, 'id-card.png');
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ set: 1, mechanism: 'chooser', verified: true });
    expect(received).toEqual([{ via: 'framed', names: ['id-card.png'], trusted: false }]);
    expect(nativeDialogs).toBe(0);
    // The node is the frame's: it is resolved, set and read on the frame's own session.
    for (const m of ['DOM.resolveNode', 'DOM.setFileInputFiles']) expect(calls.find((c) => c.method === m)?.session).toBe('frame-1');
    expect(calls.filter((c) => c.session === 'frame-1').map((c) => c.method).filter((m) => m.startsWith('Page.'))).toEqual(['Page.enable', 'Page.setInterceptFileChooserDialog', 'Page.setInterceptFileChooserDialog', 'Page.disable']);
    expect(oopifs.get('frame-1')).toEqual({ pageEnabled: false, intercepting: false });
    expect(autoAttach).toBe(false);
    expect(attachedFrames.size).toBe(0);
    expect(pageEnabled).toBe(false);
  });

  it('without its own interception the frame would open the native dialog (what #1151 found on real Chrome)', () => {
    crossSiteFrame();
    attachedFrames.add('frame-1');
    onClick(0, 0);
    expect(nativeDialogs).toBe(1);
  });

  it('a page with no frame of another site attaches nothing and enables nothing more', async () => {
    page('<button id="scripted">Upload</button>');
    hitIs(document.getElementById('scripted'));
    onClick = () => {
      const input = document.createElement('input');
      input.type = 'file';
      openChooser(input);
    };
    const r = await upload({ selector: '#scripted' }, 'cv.pdf');
    expect(r.result).toEqual({ set: 1, mechanism: 'chooser', verified: true });
    expect(calls.some((c) => c.session !== undefined)).toBe(false);
    expect(methods().filter((m) => m.startsWith('Target.'))).toEqual(['Target.setAutoAttach', 'Target.setAutoAttach']);
    expect(autoAttach).toBe(false);
  });
});

describe('mechanism `drop` (a drop zone with no input)', () => {
  function zone() {
    page('<div id="zone">Drop files here</div>');
    const el = document.getElementById('zone')!;
    hitIs(el);
    el.addEventListener('dragover', (e) => {
      if (acceptsDrop) e.preventDefault();
    });
    el.addEventListener('drop', (e) => received.push({ via: 'zone', names: Array.from((e as DragEvent).dataTransfer!.files).map((f) => f.name), trusted: e.isTrusted }));
  }

  it('drags the files onto a zone that accepts them, in order', async () => {
    zone();
    acceptsDrop = true;
    const r = await upload({ selector: '#zone' }, 'a.txt', 'b.txt');
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ set: 2, mechanism: 'drop', verified: true });
    expect(received).toEqual([{ via: 'zone', names: ['a.txt', 'b.txt'], trusted: false }]);
    expect(calls.filter((c) => c.method === 'Input.dispatchDragEvent').map((c) => c.params.type)).toEqual(['dragEnter', 'dragOver', 'drop']);
    const dragged = calls.find((c) => c.method === 'Input.dispatchDragEvent')!.params.data as { files: string[]; items: unknown[]; dragOperationsMask: number };
    expect(dragged).toEqual({ items: [], files: [`${STAGING}/a.txt`, `${STAGING}/b.txt`], dragOperationsMask: 1 });
    // The chooser was tried first, and its domain is off again.
    expect(methods()).toContain('Page.enable');
    expect(pageEnabled).toBe(false);
  });

  it('never drops on a page that does not accept the drag (Chrome would open the file in the tab): NO_FILE_FIELD', async () => {
    zone();
    acceptsDrop = false;
    const r = await upload({ selector: '#zone' }, 'a.txt');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^NO_FILE_FIELD: /);
    expect(calls.filter((c) => c.method === 'Input.dispatchDragEvent').map((c) => c.params.type)).toEqual(['dragEnter', 'dragOver', 'dragCancel']);
    expect(received).toEqual([]);
  });

  it('a target that matches nothing is NO_FILE_FIELD, with no click', async () => {
    page('<p>nothing here</p>');
    // The selector resolves to no point (pageClickPoint reports the missing element).
    const r = await upload({ selector: '#missing' }, 'a.txt');
    expect(r.error).toMatch(/^NO_FILE_FIELD: /);
    expect(methods()).not.toContain('Input.dispatchMouseEvent');
    expect(methods()).not.toContain('Page.enable');
  });
});

describe('without access to file URLs (a force-installed extension, until the owner switches it on)', () => {
  beforeEach(() => {
    fileAccess = false;
  });

  it('asks for the native dialog with a trusted click on the field, and never tries to set the path itself', async () => {
    page('<input type="file" id="f1" accept=".pdf">');
    const el = document.getElementById('f1') as HTMLInputElement;
    hitIs(el);
    onClick = () => openChooser(el);
    const r = await upload({ selector: '#f1' }, 'cv.pdf');
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ native_chooser: true, reason: 'file_access_off', field_accepts: '.pdf' });
    expect(nativeDialogs).toBe(1);
    expect(methods()).not.toContain('DOM.setFileInputFiles');
    expect(methods()).not.toContain('Page.enable');
    expect((globalThis as unknown as { chrome: { extension: { isAllowedFileSchemeAccess: ReturnType<typeof vi.fn> } } }).chrome.extension.isAllowedFileSchemeAccess).toHaveBeenCalledTimes(1);
  });

  it('upload_check reads the field after the host agent answered the dialog', async () => {
    page('<input type="file" id="f1">');
    const el = document.getElementById('f1') as HTMLInputElement;
    hitIs(el);
    await upload({ selector: '#f1' }, 'cv.pdf');
    // The person's pick, made by the agent in the native dialog.
    setFiles(el, ['cv.pdf']);
    const check = await act({ type: 'upload_check', names: ['cv.pdf'] });
    expect(check.ok).toBe(true);
    expect(check.result).toEqual({ set: 1, verified: true });
  });

  it('upload_check answers FILES_NOT_SET when the dialog left the field empty', async () => {
    page('<input type="file" id="f1">');
    hitIs(document.getElementById('f1'));
    await upload({ selector: '#f1' }, 'cv.pdf');
    vi.useFakeTimers();
    const pending = act({ type: 'upload_check', names: ['cv.pdf'] });
    await vi.advanceTimersByTimeAsync(5_000);
    const check = await pending;
    vi.useRealTimers();
    expect(check.ok).toBe(false);
    expect(check.error).toMatch(/^FILES_NOT_SET: /);
  });

  it('more than one file is FILE_ACCESS_OFF: the native dialog takes one', async () => {
    page('<input type="file" id="fm" multiple>');
    hitIs(document.getElementById('fm'));
    const r = await upload({ selector: '#fm' }, 'a.txt', 'b.txt');
    expect(r.error).toMatch(/^FILE_ACCESS_OFF: .*Allow access to file URLs/);
    expect(methods()).not.toContain('Input.dispatchMouseEvent');
  });

  it('a hidden field with nothing to click is FILE_ACCESS_OFF, so the owner learns what to switch on', async () => {
    page('<input type="file" id="h">');
    hitIs(null); // covered: the mouse cannot reach it
    const r = await upload({ selector: '#h' }, 'a.txt');
    expect(r.error).toMatch(/^FILE_ACCESS_OFF: .*Allow access to file URLs/);
  });

  it('access switched off between the question and the set: Chrome answers Not allowed, and the native dialog is used', async () => {
    page('<input type="file" id="f1">');
    hitIs(document.getElementById('f1'));
    (globalThis as unknown as { chrome: { extension: { isAllowedFileSchemeAccess: () => Promise<boolean> } } }).chrome.extension.isAllowedFileSchemeAccess = async () => true;
    const r = await upload({ selector: '#f1' }, 'cv.pdf');
    expect(r.result).toEqual({ native_chooser: true, reason: 'file_access_off' });
  });
});
