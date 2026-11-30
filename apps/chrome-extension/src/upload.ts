// Uploads (E57.15, #1149): put files the host agent staged on the node into a page's file field, the way a person's pick does.
//
// The host agent fetches each file by handle, stages it in a private directory and sends this extension the staged paths
// (`upload_set`). Bytes never pass through the extension: Chrome reads the files from disk. The mechanisms, in the order of
// `docs/decisions/agent-files.md`, section 7, and the result always names the one used:
//
//   1. `input`          the target is, or controls, an `<input type=file>`: `DOM.setFileInputFiles` on its object id.
//   2. `chooser`        no input can be resolved: a trusted click with Chrome's file chooser interception on; the chooser the
//                       page opens is answered with `DOM.setFileInputFiles` on the node Chrome names. No native dialog opens.
//   3. `drop`           the click opened no chooser: a trusted file drag onto the target, only when the page accepts the drag.
//   4. `native_chooser` the extension has no access to file URLs, or the page called `showOpenFilePicker`: a trusted click
//                       opens the node's native file dialog and the host agent types the staged path into it. The extension
//                       answers `{ native_chooser: true }` and the agent finishes with `upload_check`.
//
// Mechanisms 1 to 3 need "Allow access to file URLs" (`chrome.extension.isAllowedFileSchemeAccess()`), read for every upload.
//
// Mechanism 2 is the one place this extension enables a CDP domain (`Page.enable`, for the length of one action, disabled in a
// `finally`): without it Chrome ignores the interception and opens the native dialog (see the note in cdp.ts).
//
// What the page's field holds is read back after every set (`FILES_NOT_SET` on a difference): in a C locale Chrome drops a file
// whose name is not ASCII without an error, and it sets only the first of two files on a single-file input.

import * as cdp from './cdp.js';

/** The closed list of typed upload failures the extension can answer (the host agent adds its own). */
export type UploadCode = 'NO_FILE_FIELD' | 'FIELD_SINGLE' | 'FIELD_DISABLED' | 'FILES_NOT_SET' | 'FILE_ACCESS_OFF';

/** A typed upload failure: its message is `CODE: sentence`, never page text. */
export class UploadError extends Error {
  constructor(
    readonly code: UploadCode,
    sentence: string,
  ) {
    super(`${code}: ${sentence}`);
  }
}

export type UploadTarget = { selector: string } | { x: number; y: number };

export interface StagedFile {
  /** Where the host agent staged the file on the node. Never reported back. */
  path: string;
  /** The file's name (the last component of `path`). */
  name: string;
}

export interface UploadSetAction {
  type: 'upload_set';
  target: UploadTarget;
  files: StagedFile[];
  tab_id?: number;
}

export interface UploadCheckAction {
  type: 'upload_check';
  /** The names the native dialog was given, in order. */
  names: string[];
  tab_id?: number;
}

export type UploadMechanism = 'input' | 'chooser' | 'drop';

export interface UploadDone {
  set: number;
  mechanism: UploadMechanism;
  field_accepts?: string;
  /** Whether what the field holds was read back. */
  verified: boolean;
}

/** The native dialog is open (the trusted click was made): the host agent types the path, then sends `upload_check`. */
export interface UploadNeedsNative {
  native_chooser: true;
  /** `file_access_off`: the extension may not read file URLs. `picker`: the page called `showOpenFilePicker`. */
  reason: 'file_access_off' | 'picker';
  field_accepts?: string;
}

export interface UploadDeps {
  /** Whether the extension may read file URLs, asked for every upload. */
  fileAccess(): Promise<boolean>;
  /** Where a trusted click on the target lands, in the tab's viewport; null when the mouse cannot reach it. */
  clickPoint(tabId: number, target: UploadTarget): Promise<{ x: number; y: number } | null>;
}

/** How long a page gets to open its file chooser after the click. */
export const CHOOSER_WAIT_MS = 3_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Page functions. They are serialised into the page's main world through `Runtime.evaluate` and `Runtime.callFunctionOn`, so
// each must be self-contained (no closure over module scope).

/**
 * The `<input type=file>` a target is or controls, or null. In order: the element itself; the control of a label it is (or is
 * in); a file input inside it; the input its `for` / `aria-controls` names; then the single file input of the same form or the
 * same shadow root. A selector may be deep (`host >>> inner`: open shadow roots and same-origin frames, E55.1); a point is
 * followed into open shadow roots and same-origin frames. Self-contained.
 */
export function pageFileInput(target: { selector?: string; x?: number; y?: number }): HTMLInputElement | null {
  const isFile = (e: Element | null | undefined): e is HTMLInputElement => !!e && e.tagName === 'INPUT' && (e as HTMLInputElement).type === 'file';
  let el: Element | null = null;
  if (typeof target.selector === 'string') {
    const parts = target.selector.split('>>>').map((p) => p.trim());
    let scope: Document | ShadowRoot = document;
    for (let i = 0; i < parts.length; i++) {
      let found: Element | null;
      try {
        found = scope.querySelector(parts[i]!);
      } catch {
        return null;
      }
      if (!found) return null;
      if (i === parts.length - 1) {
        el = found;
        break;
      }
      if (found.shadowRoot) {
        scope = found.shadowRoot;
        continue;
      }
      let doc: Document | null = null;
      try {
        doc = found.tagName === 'IFRAME' || found.tagName === 'FRAME' ? (found as HTMLIFrameElement).contentDocument : null;
      } catch {
        doc = null;
      }
      if (!doc) return null;
      scope = doc;
    }
  } else if (typeof target.x === 'number' && typeof target.y === 'number') {
    let x = target.x;
    let y = target.y;
    let root: Document | ShadowRoot = document;
    for (let depth = 0; depth < 20; depth++) {
      const hit: Element | null = root.elementFromPoint(x, y);
      if (!hit || hit === el) break;
      el = hit;
      if (hit.shadowRoot) {
        root = hit.shadowRoot;
        continue;
      }
      if (hit.tagName === 'IFRAME' || hit.tagName === 'FRAME') {
        let doc: Document | null = null;
        try {
          doc = (hit as HTMLIFrameElement).contentDocument;
        } catch {
          doc = null;
        }
        if (!doc) break;
        const r = hit.getBoundingClientRect();
        x -= r.left + ((hit as HTMLElement).clientLeft || 0);
        y -= r.top + ((hit as HTMLElement).clientTop || 0);
        root = doc;
        continue;
      }
      break;
    }
  }
  if (!el) return null;
  if (isFile(el)) return el;
  // A label (the target, or one it is inside): its control.
  const label = el.closest('label') as HTMLLabelElement | null;
  if (label) {
    if (isFile(label.control)) return label.control;
    const inside = label.querySelectorAll('input[type=file]');
    if (inside.length === 1) return inside[0] as HTMLInputElement;
  }
  // A styled button that wraps its input.
  const own = el.querySelectorAll('input[type=file]');
  if (own.length === 1) return own[0] as HTMLInputElement;
  // A button that names its input.
  const root = el.getRootNode() as Document | ShadowRoot;
  for (const attr of ['for', 'aria-controls']) {
    const id = el.getAttribute(attr);
    const named = id && typeof root.getElementById === 'function' ? root.getElementById(id) : null;
    if (isFile(named)) return named;
  }
  // The single file input of the same form, or of the same shadow root.
  const form = el.closest('form');
  if (form) {
    const inForm = form.querySelectorAll('input[type=file]');
    return inForm.length === 1 ? (inForm[0] as HTMLInputElement) : null;
  }
  if (root !== el.ownerDocument) {
    const inRoot = (root as ShadowRoot).querySelectorAll('input[type=file]');
    if (inRoot.length === 1) return inRoot[0] as HTMLInputElement;
  }
  return null;
}

/** What the field allows, and a recorder of the files it is given: the names at the moment the page hears of them. Self-contained; `this` is the input. */
export function pageWatchField(this: HTMLInputElement, key: string) {
  // eslint-disable-next-line @typescript-eslint/no-this-alias
  const el = this;
  const state: { names: string[] | null; off: () => void } = { names: null, off: () => undefined };
  // Many sites empty the field in their own `change` handler; a capture listener hears the event first.
  const record = (e: Event) => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (e.target !== el && path[0] !== el) return;
    const names = Array.from(el.files ?? []).map((f) => f.name);
    if (names.length || state.names === null) state.names = names;
  };
  const win = el.ownerDocument.defaultView;
  const targets: EventTarget[] = win ? [el, win] : [el];
  for (const t of targets) {
    t.addEventListener('input', record, true);
    t.addEventListener('change', record, true);
  }
  state.off = () => {
    for (const t of targets) {
      t.removeEventListener('input', record, true);
      t.removeEventListener('change', record, true);
    }
  };
  Object.defineProperty(el, Symbol.for(key), { value: state, configurable: true, enumerable: false });
  let disabled = el.disabled;
  try {
    disabled = disabled || el.matches(':disabled');
  } catch {
    // An old engine without :disabled on inputs: the property is enough.
  }
  return { disabled, multiple: el.multiple, accept: (el.getAttribute('accept') ?? '').trim() };
}

/** The names the field was given (as the page first heard them, else as it holds them now); removes the recorder. Self-contained; `this` is the input. */
export function pageReadField(this: HTMLInputElement, key: string) {
  const sym = Symbol.for(key);
  const state = (this as unknown as Record<symbol, { names: string[] | null; off: () => void } | undefined>)[sym];
  const now = Array.from(this.files ?? []).map((f) => f.name);
  let names = now;
  if (state) {
    state.off();
    if (state.names && state.names.length) names = state.names;
    delete (this as unknown as Record<symbol, unknown>)[sym];
  }
  return { names };
}

/**
 * Listens, in the document under a point, for the drag events of one trusted file drag: whether the page accepts the drag
 * (`dragover` with `preventDefault`), and how many files its `drop` carried. Self-contained.
 */
export function pageDragProbe(key: string, x: number, y: number) {
  let doc: Document = document;
  let px = x;
  let py = y;
  for (let depth = 0; depth < 20; depth++) {
    let hit: Element | null = doc.elementFromPoint(px, py);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!hit || (hit.tagName !== 'IFRAME' && hit.tagName !== 'FRAME')) break;
    let inner: Document | null = null;
    try {
      inner = (hit as HTMLIFrameElement).contentDocument;
    } catch {
      inner = null;
    }
    if (!inner) break;
    const r = hit.getBoundingClientRect();
    px -= r.left + ((hit as HTMLElement).clientLeft || 0);
    py -= r.top + ((hit as HTMLElement).clientTop || 0);
    doc = inner;
  }
  const win = doc.defaultView ?? window;
  const state: { over: Event | null; dropped: number | null; names: string[]; off: () => void } = { over: null, dropped: null, names: [], off: () => undefined };
  const onOver = (e: Event) => {
    state.over = e;
  };
  const onDrop = (e: Event) => {
    const files = (e as DragEvent).dataTransfer?.files;
    state.dropped = files ? files.length : 0;
    state.names = files ? Array.from(files).map((f) => f.name) : [];
  };
  win.addEventListener('dragover', onOver, true);
  win.addEventListener('drop', onDrop, true);
  state.off = () => {
    win.removeEventListener('dragover', onOver, true);
    win.removeEventListener('drop', onDrop, true);
  };
  Object.defineProperty(window, Symbol.for(key), { value: state, configurable: true, enumerable: false });
  return true;
}

/** What the drag probe saw; `done` removes it. Self-contained. */
export function pageDragRead(key: string, done: boolean) {
  const sym = Symbol.for(key);
  const state = (window as unknown as Record<symbol, { over: Event | null; dropped: number | null; names: string[]; off: () => void } | undefined>)[sym];
  if (!state) return { accepted: false, dropped: null as number | null, names: [] as string[] };
  const out = { accepted: !!state.over && state.over.defaultPrevented, dropped: state.dropped, names: state.names };
  if (done) {
    state.off();
    delete (window as unknown as Record<symbol, unknown>)[sym];
  }
  return out;
}

// ---------------------------------------------------------------------------
// CDP plumbing

interface Remote {
  objectId?: string;
  subtype?: string;
  value?: unknown;
}

/** Run a page function in the main world and return its JSON value. */
async function callValue<T>(tabId: number, fn: (...a: never[]) => unknown, args: unknown[]): Promise<T> {
  const r = await cdp.send<{ result?: Remote; exceptionDetails?: unknown }>(tabId, 'Runtime.evaluate', {
    expression: `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`,
    returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error('the page could not be read');
  return r.result?.value as T;
}

/** Run a page function with `this` bound to a page object and return its JSON value. */
async function callOn<T>(tabId: number, objectId: string, fn: (...a: never[]) => unknown, args: unknown[], sessionId?: string): Promise<T> {
  const r = await cdp.sendTo<{ result?: Remote; exceptionDetails?: unknown }>(tabId, sessionId, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: fn.toString(),
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error('the field could not be read');
  return r.result?.value as T;
}

function release(tabId: number, objectId: string | undefined, sessionId?: string) {
  if (objectId) void cdp.sendTo(tabId, sessionId, 'Runtime.releaseObject', { objectId }).catch(() => undefined);
}

let seq = 0;
const newKey = () => `hexactra.upload.${Date.now().toString(36)}.${(seq++).toString(36)}.${Math.random().toString(36).slice(2)}`;

interface FieldInfo {
  disabled: boolean;
  multiple: boolean;
  accept: string;
}

interface Watched {
  objectId: string;
  key: string;
  info: FieldInfo;
  /** The out-of-process frame the input is in (a child session of the tab's), or undefined: the tab itself. */
  sessionId?: string;
}

async function watch(tabId: number, objectId: string, sessionId?: string): Promise<Watched> {
  const key = newKey();
  const info = await callOn<FieldInfo>(tabId, objectId, pageWatchField, [key], sessionId);
  return { objectId, key, info, ...(sessionId === undefined ? {} : { sessionId }) };
}

/** The field's names, checked against what was set. */
async function verify(tabId: number, w: Watched, names: string[]): Promise<number> {
  const { names: got } = await callOn<{ names: string[] }>(tabId, w.objectId, pageReadField, [w.key], w.sessionId);
  if (got.length !== names.length || got.some((n, i) => n !== names[i])) {
    throw new UploadError('FILES_NOT_SET', `the field holds ${got.length} of the ${names.length} file(s) after they were set`);
  }
  return got.length;
}

const accepts = (info: FieldInfo | undefined) => (info?.accept ? { field_accepts: info.accept.slice(0, 500) } : {});

function refuseShape(info: FieldInfo, count: number) {
  if (info.disabled) throw new UploadError('FIELD_DISABLED', 'the file field is disabled');
  if (count > 1 && !info.multiple) throw new UploadError('FIELD_SINGLE', `the file field takes one file and ${count} were given`);
}

const NOT_ALLOWED = /not allowed/i;

/** The watch a native dialog is being answered for, by tab: `upload_check` reads it. */
const pendingNative = new Map<number, Watched>();

/** Forget every pending native upload (tests). */
export function resetUploads() {
  pendingNative.clear();
  seq = 0;
}

async function nativeChooser(tabId: number, point: { x: number; y: number } | null, reason: UploadNeedsNative['reason'], count: number, watched: Watched | null): Promise<UploadNeedsNative> {
  const forget = () => {
    if (watched) {
      void callOn(tabId, watched.objectId, pageReadField, [watched.key]).catch(() => undefined);
      release(tabId, watched.objectId);
    }
  };
  if (count > 1) {
    forget();
    if (reason === 'file_access_off') {
      throw new UploadError('FILE_ACCESS_OFF', 'the extension has no access to file URLs, and the native file dialog takes one file per upload: switch on "Allow access to file URLs" for the Hexactra extension, or send one file');
    }
    throw new UploadError('FIELD_SINGLE', 'this page opens the system file dialog, which is answered with one file per upload');
  }
  if (!point) {
    forget();
    if (reason === 'file_access_off') {
      throw new UploadError('FILE_ACCESS_OFF', 'the extension has no access to file URLs and the target cannot be clicked to open a file dialog: switch on "Allow access to file URLs" for the Hexactra extension');
    }
    throw new UploadError('NO_FILE_FIELD', 'the target cannot be clicked');
  }
  if (watched) pendingNative.set(tabId, watched);
  else pendingNative.delete(tabId);
  await cdp.clickAt(tabId, point.x, point.y);
  return { native_chooser: true, reason, ...accepts(watched?.info) };
}

/** Mechanism 3: a trusted file drag, only onto a page that accepts it. */
async function drop(tabId: number, point: { x: number; y: number }, files: StagedFile[]): Promise<UploadDone> {
  const key = newKey();
  const data = { items: [], files: files.map((f) => f.path), dragOperationsMask: 1 };
  const at = { x: point.x, y: point.y, data };
  await callValue(tabId, pageDragProbe, [key, point.x, point.y]);
  let seen = { accepted: false, dropped: null as number | null, names: [] as string[] };
  try {
    await cdp.send(tabId, 'Input.dispatchDragEvent', { type: 'dragEnter', ...at });
    await cdp.send(tabId, 'Input.dispatchDragEvent', { type: 'dragOver', ...at });
    seen = await callValue(tabId, pageDragRead, [key, false]);
    if (!seen.accepted) {
      // The page does not take a drop here. Dropping anyway would make Chrome open the file in the tab.
      await cdp.send(tabId, 'Input.dispatchDragEvent', { type: 'dragCancel', ...at }).catch(() => undefined);
      throw new UploadError('NO_FILE_FIELD', 'the target is not a file field, opened no file chooser and does not take a dropped file');
    }
    await cdp.send(tabId, 'Input.dispatchDragEvent', { type: 'drop', ...at });
    seen = await callValue(tabId, pageDragRead, [key, false]);
  } catch (e) {
    if (e instanceof UploadError) throw e;
    if (NOT_ALLOWED.test(e instanceof Error ? e.message : String(e))) {
      throw new UploadError('FILE_ACCESS_OFF', 'the extension has no access to file URLs: switch on "Allow access to file URLs" for the Hexactra extension');
    }
    throw e;
  } finally {
    await callValue(tabId, pageDragRead, [key, true]).catch(() => undefined);
  }
  const names = files.map((f) => f.name);
  if (seen.dropped !== names.length || seen.names.some((n, i) => n !== names[i])) {
    throw new UploadError('FILES_NOT_SET', `the page's drop carried ${seen.dropped ?? 0} of the ${names.length} file(s)`);
  }
  return { set: names.length, mechanism: 'drop', verified: true };
}

/** Mechanism 2, then 4 or 3: click with the chooser intercepted and answer what the page opens. */
async function chooser(tabId: number, point: { x: number; y: number }, files: StagedFile[]): Promise<UploadDone | UploadNeedsNative> {
  const names = files.map((f) => f.name);
  let picker = false;
  // The tab's frames of other sites run in their own renderers and open their own choosers: they are intercepted too (#1151).
  let frames: string[] = [];
  let autoAttached = false;
  const intercepted: string[] = [];
  // The one place a CDP domain is enabled: Chrome ignores the interception without it (decision record, section 7).
  await cdp.send(tabId, 'Page.enable');
  try {
    await cdp.send(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
    autoAttached = true;
    frames = await cdp.frameSessions(tabId).catch(() => []);
    for (const sessionId of frames) {
      try {
        await cdp.sendTo(tabId, sessionId, 'Page.enable');
        intercepted.push(sessionId);
        await cdp.sendTo(tabId, sessionId, 'Page.setInterceptFileChooserDialog', { enabled: true });
      } catch {
        // A frame that went away, or cannot be intercepted: a chooser it opens is the native dialog, as before.
      }
    }
    const opened = cdp.waitForSessionEvent<{ backendNodeId?: number; mode?: string }>(tabId, 'Page.fileChooserOpened', CHOOSER_WAIT_MS);
    let got: { params: { backendNodeId?: number; mode?: string }; sessionId: string | undefined } | null;
    try {
      await cdp.clickAt(tabId, point.x, point.y);
      got = await opened.promise;
    } finally {
      opened.cancel();
    }
    const event = got?.params ?? null;
    // The input is a node of the target that opened the chooser: the tab, or one of its frames.
    const session = got?.sessionId;
    if (event && typeof event.backendNodeId === 'number') {
      if (names.length > 1 && event.mode !== 'selectMultiple') throw new UploadError('FIELD_SINGLE', `the file field takes one file and ${names.length} were given`);
      // The input the page clicked, which may be in no document: read back through its own object.
      let watched: Watched | null = null;
      try {
        const node = await cdp.sendTo<{ object?: Remote }>(tabId, session, 'DOM.resolveNode', { backendNodeId: event.backendNodeId });
        if (node.object?.objectId) watched = await watch(tabId, node.object.objectId, session);
      } catch {
        watched = null;
      }
      try {
        if (watched) refuseShape(watched.info, names.length);
        await cdp.sendTo(tabId, session, 'DOM.setFileInputFiles', { backendNodeId: event.backendNodeId, files: files.map((f) => f.path) });
        if (!watched) return { set: names.length, mechanism: 'chooser', verified: false };
        // The page hears `change` a moment after the command answers.
        await sleep(50);
        const set = await verify(tabId, watched, names);
        return { set, mechanism: 'chooser', verified: true, ...accepts(watched.info) };
      } finally {
        release(tabId, watched?.objectId, session);
      }
    }
    // The page called `showOpenFilePicker`: it got an AbortError that names the interception, and only the native dialog answers it.
    picker = event !== null;
  } finally {
    for (const sessionId of intercepted) {
      await cdp.sendTo(tabId, sessionId, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined);
      await cdp.sendTo(tabId, sessionId, 'Page.disable').catch(() => undefined);
    }
    if (autoAttached) await cdp.releaseFrameSessions(tabId, frames);
    await cdp.send(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined);
    await cdp.send(tabId, 'Page.disable').catch(() => undefined);
  }
  if (picker) return nativeChooser(tabId, point, 'picker', names.length, null);
  return drop(tabId, point, files);
}

/** Set staged files on the target. Throws `UploadError` for a typed failure. */
export async function uploadSet(tabId: number, action: UploadSetAction, deps: UploadDeps): Promise<UploadDone | UploadNeedsNative> {
  const files = action.files;
  const names = files.map((f) => f.name);
  pendingNative.delete(tabId);
  let access = await deps.fileAccess();
  // Mechanism 1: the input the target is or controls.
  const found = await cdp.send<{ result?: Remote }>(tabId, 'Runtime.evaluate', {
    expression: `(${pageFileInput.toString()})(${JSON.stringify(action.target)})`,
    returnByValue: false,
  });
  const objectId = found.result?.subtype === 'node' ? found.result.objectId : undefined;
  if (objectId) {
    const watched = await watch(tabId, objectId);
    let keep = false;
    try {
      refuseShape(watched.info, names.length);
      if (access) {
        try {
          await cdp.send(tabId, 'DOM.setFileInputFiles', { objectId, files: files.map((f) => f.path) });
          const set = await verify(tabId, watched, names);
          return { set, mechanism: 'input', verified: true, ...accepts(watched.info) };
        } catch (e) {
          if (e instanceof UploadError || !NOT_ALLOWED.test(e instanceof Error ? e.message : String(e))) throw e;
          // Chrome refused the path: file access was switched off since it was read.
          access = false;
        }
      }
      // Mechanism 4: the field is there, but only a person's pick may fill it.
      const point = await deps.clickPoint(tabId, action.target);
      keep = true;
      return await nativeChooser(tabId, point, 'file_access_off', names.length, watched);
    } finally {
      if (!keep) {
        void callOn(tabId, watched.objectId, pageReadField, [watched.key]).catch(() => undefined);
        release(tabId, objectId);
      }
    }
  }
  release(tabId, found.result?.objectId);
  const point = await deps.clickPoint(tabId, action.target);
  if (!access) return nativeChooser(tabId, point, 'file_access_off', names.length, null);
  if (!point) throw new UploadError('NO_FILE_FIELD', 'the target is not a file field and cannot be clicked');
  return chooser(tabId, point, files);
}

/**
 * After the host agent answered the native dialog: what the field holds. `verified: false` when the page has no file input to
 * read (it called `showOpenFilePicker`): the dialog took the path and closed, and that is all that is known.
 */
export async function uploadCheck(tabId: number, action: UploadCheckAction): Promise<{ set: number; verified: boolean; field_accepts?: string }> {
  const watched = pendingNative.get(tabId);
  pendingNative.delete(tabId);
  if (!watched) return { set: action.names.length, verified: false };
  try {
    // The page hears `change` a moment after the dialog closes.
    let last: unknown;
    for (let i = 0; i < 10; i++) {
      const peek = await cdp.send<{ result?: Remote }>(tabId, 'Runtime.callFunctionOn', {
        objectId: watched.objectId,
        functionDeclaration: `function(k){const s=this[Symbol.for(k)];return (s&&s.names&&s.names.length)||this.files.length}`,
        arguments: [{ value: watched.key }],
        returnByValue: true,
      });
      last = peek.result?.value;
      if (last) break;
      await sleep(200);
    }
    const set = await verify(tabId, watched, action.names);
    return { set, verified: true, ...accepts(watched.info) };
  } finally {
    release(tabId, watched.objectId);
  }
}
