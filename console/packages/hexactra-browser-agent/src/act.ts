// Running one browser action under the run's rules (E38.5), and turning its result into the text the model reads and the step a person
// reads. Every browser tool that acts goes through `act`; none of them records the step itself.
import { actionTarget, clip, digest, inCommitTool, LEASE_LOST_TEXT, mutatingAction, redactUrl, STOPPED_TEXT, type GateTarget } from '@marinoscar/hexactra-agent';
import { ACTION_TIMEOUT_MS, BrowserAborted, BrowserError, type DownloadStarted } from './browser-port';
import type { BrowserContext } from './context';
import { noteSignInTyping } from './sign-in-typing';
import { waitWhileBusy } from './busy';
import { afterStayClick, mayTickStayBox } from './stay-signed-in';
import { codeBoxesNote } from './fill-report';
import { changeNote, deltaResults, placeNote, unchangedAfter } from './page';
import { hitText, missedSelectorHint } from './inspect-text';
import { extractScript, extractText, type ExtractValue } from './extract';
import { ALREADY_TICKED_SUMMARY, ALREADY_TICKED_TEXT, boxState, knownBox, noteTicked } from './tick-once';

/** What the stall detector learns from a result beyond its arguments (#405): where the page is, and whether new content came back. */
type StallExtra = { url?: string | null; title?: string | null; contentHash?: string; resultKey?: string };

/** What a click or key press asks `act` to check after it (E52.3): the page digest taken before it was sent. */
export interface SettleCheck {
  before: string | null;
}

/** The model's text and the step's summary when a click or key press changed nothing on the page (E52.3, #1018). */
export const NO_CHANGE_TEXT =
  'ok, but nothing changed on the page after this (it may have been ignored, or the change is inside a frame or a drawing this check cannot see). Do not repeat it blindly: look at the page, then try click_mark or click_at at the element, or the keyboard.';
export const NO_CHANGE_SUMMARY = 'done; no change seen on the page';

/** Run one browser action under the policy, record it, and return what the model sees. */
export async function act(ctx: BrowserContext, action: Record<string, unknown>, reason?: string, target?: { x: number; y: number; w?: number; h?: number }, commits?: GateTarget | null, settle?: SettleCheck): Promise<string> {
  const started = Date.now();
  const type = String(action.type);
  // Another job took the run, Stop or Pause was pressed, or a budget is spent: nothing is sent and nothing is recorded.
  const refused = await ctx.preflight();
  if (refused) return refused;
  await ctx.setActivity('acting', { action, reason, timeoutMs: ACTION_TIMEOUT_MS, target: target ?? actionTarget(action, ctx.ext.state.marks.values()) });
  try {
    // E59.19 (#1383): a box this run ticked, and still ticked, is not clicked again (a second click would untick it). Nothing is sent.
    if (type === 'click' && typeof action.selector === 'string' && (ctx.memory.ticked ?? []).includes(action.selector)) {
      const ticked = await boxState(ctx, action.selector);
      if (ticked === true) {
        await ctx.record('action', type, action, true, ALREADY_TICKED_SUMMARY, started, reason);
        return ALREADY_TICKED_TEXT;
      }
      if (ticked === false) noteTicked(ctx, action.selector, false);
    }
    // An action that can commit something (a gated click, a commit-class tool, any action after an approved confirmation)
    // is written as an intent before it is sent (E38.3).
    const commit = commits || inCommitTool() || (mutatingAction(type) && Boolean(ctx.memory.pendingConfirmation || ctx.memory.confirmedTarget));
    const intent = commit ? await ctx.openIntent(type, action, commits ?? null) : null;
    if (commit && intent === null) return LEASE_LOST_TEXT;
    return await runAction(ctx, action, type, started, reason, intent, settle);
  } finally {
    // Back to the model, which reads the result and picks the next step.
    await ctx.setActivity('thinking');
  }
}

async function runAction(ctx: BrowserContext, action: Record<string, unknown>, type: string, started: number, reason?: string, intent: number | null = null, settle?: SettleCheck): Promise<string> {
  const { browser, state: page, masking, observationChars } = ctx.ext;
  let op;
  try {
    // page_extract (E60.8) is our own script, evaluated by the extension; the step records the tool's arguments, never the script.
    const sent = type === 'page_extract' ? { type: 'evaluate', script: extractScript({ selector: typeof action.selector === 'string' ? action.selector : null, expand: action.expand !== false, load_more: action.load_more === true, links: action.links === true }), await_promise: true } : action;
    op = await browser.act(sent, ACTION_TIMEOUT_MS, { signal: ctx.ports.control.abortSignal });
  } catch (e) {
    // Stop ended the wait (E38.1): the host finishes the action by itself, so its effect is not known.
    if (e instanceof BrowserAborted) {
      ctx.state.stop = 'cancel';
      await ctx.record('action', type, action, false, 'Stopped by the owner while this was running; its effect on the page is not known.', started, reason);
      return STOPPED_TEXT;
    }
    const msg = e instanceof BrowserError ? e.message : String(e);
    noteSignInTyping(ctx, type, action, false, {});
    await ctx.record('action', type, action, false, msg, started, reason, undefined, intent);
    return `Error: ${msg}`;
  }
  // Blocked pages, then the downloads the action started (E57.12): '' without the host's hook, so a host without agent files reads as before.
  // A click that started a download did something although the page looks the same, so the "nothing changed" report below is not given for it.
  const blockedNote = `${await recordBlocked(ctx, op.navigation_blocked)}${await startedNote(ctx, op.downloads_started)}`;
  if (op.state !== 'succeeded') {
    const msg = op.error ?? op.state;
    noteSignInTyping(ctx, type, action, false, {});
    await ctx.record('action', type, action, false, msg, started, reason, undefined, intent);
    // E55.4: in the inspector mode, a selector that matched nothing points to the marks that may be what was meant.
    const hint = ctx.ports.policy.policy.elements === 'inspector' && /no element matches/i.test(msg) ? missedSelectorHint(String(action.selector ?? ''), ctx.ext.state.marks) : '';
    return `Failed (${op.state}): ${msg}${hint}${blockedNote}`;
  }
  const result = op.result ?? {};
  noteSignInTyping(ctx, type, action, true, result);
  // E58.25: the selectors clicked in this job, so a wait for one that is gone returns early (`wait_for`).
  if (type === 'click' && typeof action.selector === 'string') page.clicked = [...(page.clicked ?? []).filter((s) => s !== action.selector), action.selector].slice(-20);
  let summary = 'done';
  let forModel = 'ok';
  let extra: StallExtra = {};
  if (type === 'navigate') {
    extra = { url: String(result.url ?? ''), title: typeof result.title === 'string' ? result.title : null };
    // The model needs the real URL; the stored step gets it without its query.
    forModel = `at ${String(result.url ?? '')} — ${String(result.title ?? '')}`;
    summary = `at ${redactUrl(String(result.url ?? ''))} — ${clip(String(result.title ?? ''), 200)}`;
  }
  // Inputs the host filled from a provider (an identity detail, a saved login's password) are never read back (E37.6).
  const filledHere = await masking.filledNow();
  if (type === 'text') {
    let text = String(result.text ?? '');
    const asked = typeof action.selector === 'string' ? action.selector : null;
    // A read of the filled input itself, or of an element that holds one, returns the marker instead of the page's text.
    const hidden = asked && filledHere.length ? await masking.maskedText(asked, filledHere) : null;
    if (hidden !== null) text = hidden;
    extra = { contentHash: digest(text) };
    summary = `read ${text.length} characters`;
    forModel = clip(text, observationChars);
  }
  if (type === 'page_extract') {
    const v = (result.value ?? {}) as ExtractValue;
    if (!v.ok) {
      const msg = v.error ?? 'the page could not be read';
      await ctx.record('action', type, action, false, msg, started, reason, undefined, intent);
      return `Failed: ${msg}${typeof action.selector === 'string' ? ` (${action.selector})` : ''}. Call page_extract with selector null to read the whole page, and use a section's selector from its list.`;
    }
    // A scope that is or holds an input the host filled from the owner's saved details reads as the marker (E37.6), as read_text does.
    const hidden = filledHere.length ? await masking.maskedText(typeof action.selector === 'string' ? action.selector : String(v.scope ?? 'main'), filledHere) : null;
    const shown = hidden !== null ? { ...v, text: hidden, total: hidden.length, links: [] } : v;
    const out = extractText(shown, typeof action.offset === 'number' ? action.offset : 0, observationChars);
    extra = { url: v.url ?? null, title: v.title ?? null, contentHash: digest(shown.text ?? '') };
    summary = `read ${out.shown.toLocaleString('en-US')} of ${out.total.toLocaleString('en-US')} characters of ${clip(String(v.scope ?? ''), 100)}${v.expanded ? `, after expanding ${v.expanded}` : ''}${v.loaded?.grew ? ', after loading more' : ''}`;
    forModel = out.text;
  }
  if (type === 'elements') {
    let els = (result.elements as Array<Record<string, unknown>> | undefined) ?? [];
    if (filledHere.length) els = await masking.maskElements(els, filledHere);
    page.labels.clear();
    extra = { contentHash: digest(JSON.stringify(els.map((el) => [el.selector, el.text, el.name]))) };
    for (const el of els) {
      const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
      page.labels.set(String(el.selector), { label: str(el.aria_label) ?? str(el.text) ?? str(el.name), role: str(el.role), tag: str(el.tag), inputType: str(el.type) });
    }
    summary = `${els.length} interactive elements`;
    forModel = clip(JSON.stringify(els.map((el) => ({ selector: el.selector, tag: el.tag, role: el.role, text: el.text, type: el.type, name: el.name }))), observationChars);
  }
  if (type === 'scroll') extra = { resultKey: `y${String(result.y ?? '')}` };
  if (type === 'scroll') summary = forModel = `scrolled to ${String(result.y ?? '?')}`;
  if (type === 'evaluate') {
    // A script that could read a form control's value, while a filled input is on the page: best effort, deliberately broad.
    const hidden = filledHere.length > 0 && masking.hidesScript(String(action.script ?? ''));
    const value = hidden ? JSON.stringify(masking.marker) : (JSON.stringify(result.value ?? null) ?? 'undefined');
    extra = { contentHash: digest(value) };
    summary = `returned ${String(result.type ?? typeof result.value)} (${value.length} characters)`;
    // A script can return anything (owner run 844517a1: 13,466,737 characters): the model reads at most `observationChars`, and is told
    // when the value was cut (E59.16), so it asks for less instead of reading a truncated object as the whole page.
    forModel = hidden ? `string: ${value}` : clipEvaluated(`${String(result.type ?? '')}: ${value}${result.description ? ` (${String(result.description)})` : ''}`, observationChars);
  }
  if (type === 'tabs') {
    const tabs = (result.tabs as Record<string, unknown>[] | undefined) ?? [];
    const active = tabs.find((t) => t.active === true);
    if (active && typeof active.url === 'string') extra = { url: active.url, title: typeof active.title === 'string' ? active.title : null };
    summary = `${tabs.length} tabs`;
    forModel = clip(JSON.stringify(tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.active }))), observationChars);
  }
  if (type === 'click') {
    // How the extension clicked (E52.1, #1016): a real mouse click is the ordinary case and reads as before. A script click (the mouse
    // could not reach the element) may be ignored by the page, so the model is told; a result without `method` is an older extension.
    const disabled = result.disabled === true ? ' The element is disabled.' : '';
    // E58.9: a banner over the element was closed (its own close control, a real click) or scrolled past first; the step says so.
    // E59.12: a dialog over it was dismissed with its own control (a real click), or a fading or invisible layer over it went away.
    const cleared =
      result.cleared === 'closed'
        ? 'closed a banner that covered it, then '
        : result.cleared === 'scrolled'
          ? 'scrolled it clear of a banner, then '
          : result.cleared === 'dialog'
            ? 'dismissed a dialog that covered it, then '
            : result.cleared === 'waited'
              ? 'waited for a layer over it to go, then '
              : '';
    if (result.method === 'synthetic') {
      // E58.14: why the mouse could not be used, from the extension's own facts (what was on top, how many elements matched).
      const why = scriptClickWhy(result);
      summary = `done (${cleared}clicked by script as the last resort: the element could not be reached with the mouse${why.owner})${disabled}`;
      forModel = `ok (${cleared}clicked by script as the last resort, because ${why.model}; the page may ignore that. ${why.next})${disabled}`;
    } else if (cleared) {
      summary = `done (${cleared}clicked it with the mouse)${disabled}`;
      forModel = `ok (${cleared}clicked it with the mouse).${disabled}`;
    } else if (disabled) {
      summary = `done.${disabled}`;
      forModel = `ok.${disabled}`;
    }
  }
  if (type === 'type' && result.submitted === 'synthetic') {
    // Typed, then submitted by script because the debugger was not available (E52.12): the page may ignore that Enter.
    summary = `${summary === 'done' ? 'typed' : summary}; submitted by script (the page may ignore it)`;
    forModel = 'ok, typed; the Enter that submits was sent by script because the debugger was not available, and the page may ignore it. If nothing was sent, click the send or submit control.';
  }
  if (type === 'press' && result.method === 'synthetic') {
    // The debugger was not available (E52.12, #1030): the key was dispatched by script, which a page may ignore.
    summary = 'done (pressed by script: the page may ignore it)';
    forModel = 'ok (pressed by script, because the debugger was not available; the page may ignore it. If nothing changed, click the control instead.)';
  }
  if (type === 'new_tab') summary = forModel = `opened tab ${String(result.tab_id ?? '?')}`;
  // E55.3: what is at a point, or what a position click hit. A field filled from the owner's saved details is never read back (E37.6).
  let hitNote = '';
  const described = type === 'inspect' ? result : type === 'click_at' && action.report === true && result.hit && typeof result.hit === 'object' ? (result.hit as Record<string, unknown>) : null;
  if (described) {
    const sel = typeof described.selector === 'string' ? described.selector : null;
    const covered = sel && filledHere.length && (await masking.maskedText(sel, filledHere)) !== null;
    const shown = covered ? { ...described, name: masking.marker, text: masking.marker } : described;
    if (type === 'inspect') {
      forModel = hitText(shown);
      summary = clip(hitText(shown, true), 300);
      extra = { contentHash: digest(forModel) };
    } else {
      hitNote = ` — it hit ${hitText(shown, true)}`;
    }
  }
  if (type === 'type') {
    // A code split into boxes (E49.1, #958): how many were filled, or that the page moved on. A plain field keeps "ok".
    const note = codeBoxesNote(result);
    if (note) summary = forModel = note.startsWith('into') ? `typed ${note}` : `typed; ${note}`;
    // A sign-in field checked in the page (E58.25): it did not keep the first typing and was typed again with real keys.
    else if (result.retyped === true) summary = forModel = 'typed (the field did not keep the first typing; typed again with real keys, and it now holds it)';
  }
  // A click or key press that left the page exactly as it was (E52.3): the model is told before it repeats it. Still ok: a report.
  // E54.2: only the checks after this action may say where the page is now.
  const delta = deltaResults(ctx);
  // E58.27: the page as the check before the action saw it, to say what changed.
  const prior = page.place ?? null;
  if (delta) page.place = null;
  if (settle && !blockedNote && (await unchangedAfter(ctx, settle.before))) {
    summary = NO_CHANGE_SUMMARY;
    forModel = NO_CHANGE_TEXT;
    // A closed, content-free span attribute; the host keeps it (`hexactra.page.unchanged`).
    ctx.ports.telemetry.toolAttributes({ 'hexactra.page.unchanged': true });
  } else if (delta && settle && !blockedNote && page.place) {
    // The page changed: say where it is now, so the model does not spend a turn reading it (E54.2, #1083).
    forModel = `${forModel}${ctx.ports.policy.policy.planActions === true ? changeNote(prior, page.place) : placeNote(page.place)}`;
  }
  if (hitNote) {
    forModel = `${forModel}${hitNote}`;
    summary = clip(`${summary}${hitNote}`, 300);
  }
  // E59.13 (#1321): how a type, click or key reached the page, on the step for the owner (never for the model).
  // E59.19: a click on a known checkbox says what state it left the box in, and the run remembers a box it ticked.
  if (type === 'click' && typeof action.selector === 'string' && knownBox(ctx, action.selector)) {
    const ticked = await boxState(ctx, action.selector);
    if (ticked !== null) {
      noteTicked(ctx, action.selector, ticked);
      const note = ticked ? 'the box is now ticked' : 'the box is now not ticked';
      if (forModel === NO_CHANGE_TEXT) {
        summary = 'done';
        forModel = 'ok';
      }
      forModel = `${forModel} (${note}).`;
      summary = `${summary} (${note})`;
    }
  }
  const input = inputMethodNote(type, result);
  if (input) summary = `${summary} ${input}`;
  await ctx.record('action', type, action, true, summary, started, reason, extra, intent);
  await noteExtension(ctx, result.ext);
  // E58.28: any click that ticked a "keep me signed in" box (the model's, a plan's) gets the confirmation the harness's own tick gets.
  const stayNote = type === 'click' && typeof action.selector === 'string' && !ctx.state.stop && mayTickStayBox(ctx, action.selector, result) ? await afterStayClick(ctx, action.selector) : '';
  // E58.9: a page still loading after a click, a key press or a submit is waited for here, not re-read by the model.
  const mayLoad = type === 'click' || type === 'click_at' || type === 'press' || (type === 'type' && action.submit === true);
  const waited = mayLoad && !ctx.state.stop ? await waitWhileBusy(ctx) : '';
  // E59.1: on the sign-in page of a site with a learned routine, the turn ends and the harness signs in before the next model call.
  const routine = (mayLoad || type === 'navigate') && !ctx.state.stop ? await signInPageNote(ctx) : '';
  return `${forModel}${stayNote}${waited}${blockedNote}${routine}`;
}

/**
 * How an action reached the page (E59.13, #1321), as the step records it: `(input: os)` the node's own keyboard and mouse with the
 * browser's debugger detached, `(input: mouse)` or `(input: keys)` the browser's trusted input, `(input: synthetic)` a script. When the
 * node's keyboard and mouse were meant but not used, why (a short code from the node: `pointer_missed`, `window_not_focused`...). ''
 * when the result does not say (an older extension, another action): the step reads as before.
 */
export function inputMethodNote(type: string, result: Record<string, unknown>): string {
  if (!['click', 'click_at', 'type', 'type_keys', 'press', 'key'].includes(type)) return '';
  const m = result.method;
  const word = m === 'os' ? 'os' : m === 'pointer' ? 'mouse' : m === 'keys' ? 'keys' : m === 'synthetic' ? 'synthetic' : null;
  if (!word) return '';
  // A click or key pressed by script already says so ("clicked by script as the last resort", "pressed by script").
  if (word === 'synthetic' && (type === 'click' || type === 'press')) return '';
  const why = typeof result.os_fallback === 'string' ? (/^[a-z_]{1,40}/.exec(result.os_fallback)?.[0] ?? '') : '';
  // #1487: the node focused the field by script (a focus trap) and still typed with its own keyboard.
  const script = word === 'os' && result.focus === 'script' ? '; focus by script' : '';
  return why ? `(input: ${word}${script}; not the node's keyboard and mouse: ${why})` : `(input: ${word}${script})`;
}

/** The host's sign-in routine note (E59.1), ending the turn; '' without the hook, without a routine for the page, or when the hook fails. */
async function signInPageNote(ctx: BrowserContext): Promise<string> {
  const hook = ctx.ext.hooks.signInPage;
  if (!hook) return '';
  try {
    const note = await hook();
    if (!note) return '';
    ctx.state.stop ??= 'look';
    return `\n${note}`;
  } catch {
    return '';
  }
}

/**
 * What the host says about the downloads an action started (#1144, E57.12): a line of its own after the result, for the model only (the
 * step's summary does not change). '' without the hook or without a download; a hook that fails adds nothing and never fails the action.
 */
async function startedNote(ctx: BrowserContext, started: readonly DownloadStarted[] | undefined): Promise<string> {
  const hook = ctx.ext.hooks.downloadsStarted;
  if (!hook || !Array.isArray(started) || started.length === 0) return '';
  try {
    const note = await hook(started);
    return note ? `\n${note}` : '';
  } catch {
    return '';
  }
}

/**
 * Navigations the browser blocked under the run's allowed sites (#508), each as its own step. Like a routing step it takes a `seq`,
 * never the step count or the actions budget. Returns a note for the model, or ''.
 */
async function recordBlocked(ctx: BrowserContext, blocked: Array<{ host: string; at: string }> | undefined): Promise<string> {
  const hosts = [...new Set((blocked ?? []).map((b) => String(b.host)).filter(Boolean))].slice(0, 10);
  for (const host of hosts) {
    ctx.state.seq += 1;
    await ctx.ports.store.appendStep({ seq: ctx.state.seq, kind: 'navigation_blocked', action: null, args: { host }, ok: false, summary: clip(`blocked a page on ${host}: not in this run's allowed sites`, 1_900), durationMs: 0 });
  }
  return hosts.length ? `\n(The browser blocked a page on ${hosts.join(', ')}: not in this run's allowed sites.)` : '';
}

/** The parts of a script click's text that say why the mouse was not used (E58.14, #1236). An older extension's result reads as before. */
export function scriptClickWhy(result: Record<string, unknown>): { owner: string; model: string; next: string } {
  const top = typeof result.top === 'string' && result.top ? clip(result.top, 80) : '';
  const matches = typeof result.matches === 'number' && result.matches > 1 ? result.matches : 0;
  const parts: string[] = [];
  if (result.why === 'zero_size') parts.push('it has no size on the page');
  else if (result.why === 'offscreen') parts.push('it is off screen');
  else if (result.why === 'covered' && top) parts.push(`${top}${result.cover === 'invisible' ? ', an invisible layer,' : ''} is on top of it`);
  else if (result.why === 'no_debugger') parts.push('the debugger could not drive this tab');
  if (matches) parts.push(`the selector matches ${matches} elements and the first one was used`);
  const owner = parts.length ? `: ${parts.join('; ')}` : '';
  const model = parts.length ? parts.join('; ') : 'the element is covered or off screen';
  const next = matches ? 'If nothing changed, use a selector that names only the element you mean, or click_mark or click_at.' : 'If nothing changed, use click_mark or click_at.';
  return { owner, model, next };
}

/**
 * Which browser extension ran this run's clicks (E58.14, #1236), as one note in the trace: the first click that reports it, and again
 * only if it changes (a node updated mid-run). A version string only, checked: never page text. An older extension reports none.
 */
async function noteExtension(ctx: BrowserContext, ext: unknown): Promise<void> {
  if (typeof ext !== 'string' || !/^\d+(\.\d+){0,3}(\+[0-9a-f]{7})?$/.test(ext) || ctx.memory.extension === ext) return;
  ctx.memory.extension = ext;
  await ctx.note('note', 'extension', `Browser extension ${ext}.`);
}

/** An evaluate result as the model reads it (E59.16): at most `max` characters, and a cut says so with the full length. */
export function clipEvaluated(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… [cut: the first ${max.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters. Return only what you need: pick fields, or slice long text.]`;
}
