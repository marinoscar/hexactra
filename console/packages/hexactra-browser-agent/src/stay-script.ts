// The page scripts of "stay signed in" (E58.9, E58.22): plain strings with no imports, so a real-Chrome test runs exactly these in a
// browser (apps/chrome-extension/tests/stay-modal-real-chrome.test.ts).


/** What a dialog is, for the confirmation of a "keep me signed in" box (E58.22). */
const DIALOGS = '[role=dialog], [role=alertdialog], dialog[open], [aria-modal="true"], .modal, [class*="modal" i], ngb-modal-window';

/** The words of the button that confirms that dialog ("Got it", "OK", "Continue"...). Only these, the whole label. */
export const STAY_CONFIRM = /^(got it|ok|okay|continue|yes|confirm|i understand|understood|accept|done)[.!]?$/i;
/** Words a confirming button never has: "Cancel" undoes the tick, so it is never pressed. */
export const STAY_NEVER = /cancel|close|dismiss|\bno\b|back|don.t|undo/i;

/**
 * The words of a dialog about keeping a sign-in (E58.28, #1287): AT&T's "Heads up — This feature reduces the need to sign in again". Only
 * such a dialog is confirmed when the box was ticked by a click of the model's own, or when it covers Sign in with the box ticked.
 */
export const STAY_DIALOG = /sign(ed)? ?in|log(ged)? ?in|keep me|remember (me|this|my)|stay (signed|logged)|this (device|computer|browser)/i;

/** The words of a box that keeps a sign-in (any case). */
export const STAY_SIGNED_IN = /keep me (signed|logged) ?in|stay (signed|logged) ?in|remember me|remember (this|my) (device|computer|browser)|trust this (device|computer|browser)|don.t ask (again )?on this (device|computer|browser)/i;

/**
 * The page script that finds an unticked box with those words (its label, its `aria-label`, or the text around it) and marks the element a
 * click should land on (the box, or its label when the box itself is hidden, as styled boxes are) with `data-hexactra-stay`. Returns
 * `{ found: true }` or `{ found: false }`; no page text leaves the page. The marker comment lets a test fabric recognise it.
 */
export function stayScript(): string {
  return `/* hexactra:stay-signed-in */(() => {
  const words = ${STAY_SIGNED_IN.toString()};
  for (const old of document.querySelectorAll('[data-hexactra-stay]')) old.removeAttribute('data-hexactra-stay');
  const shown = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const textOf = (el) => (el ? (el.innerText || el.textContent || '') : '').replace(/\\s+/g, ' ').trim().slice(0, 200);
  const boxes = [...document.querySelectorAll('input[type=checkbox]'), ...document.querySelectorAll('[role=checkbox]')];
  for (const box of boxes) {
    const ticked = box.tagName === 'INPUT' ? box.checked : box.getAttribute('aria-checked') === 'true';
    if (ticked || box.disabled) continue;
    const label = (box.id && document.querySelector('label[for="' + CSS.escape(box.id) + '"]')) || box.closest('label');
    const named = [box.getAttribute('aria-label') || '', textOf(label), textOf(box.parentElement), textOf(box.parentElement && box.parentElement.parentElement)];
    if (!named.some((t) => t.length <= 200 && words.test(t))) continue;
    const target = shown(box) ? box : shown(label) ? label : null;
    if (!target) continue;
    // E58.22: the dialogs already open now are not the box's confirmation; only one that opens after the tick is.
    for (const old of document.querySelectorAll('[data-hexactra-old-dialog]')) old.removeAttribute('data-hexactra-old-dialog');
    for (const d of document.querySelectorAll(${JSON.stringify(DIALOGS)})) if (shown(d)) d.setAttribute('data-hexactra-old-dialog', '1');
    target.setAttribute('data-hexactra-stay', '1');
    return { found: true };
  }
  return { found: false };
})()`;
}

/** The selector `stayScript` marks. */
export const STAY_SELECTOR = '[data-hexactra-stay="1"]';

/**
 * After the box was ticked (E58.22, #1264): AT&T and others open a "Heads up" dialog about the checkbox, with "Cancel" and "Got it". The
 * script finds a visible dialog that was not open before the tick, and in it the button whose whole label is a confirmation word (never one
 * with "Cancel", "Close", "No"...), and marks it with `data-hexactra-stay-ok` for a real click. Returns `{ found }`; no page text leaves the page.
 */
export function stayConfirmScript(relaxed = false): string {
  return `/* hexactra:stay-confirm */(() => {
  const ok = ${STAY_CONFIRM.toString()};
  const never = ${STAY_NEVER.toString()};
  // E58.28: after a tick nobody marked the open dialogs for (the model's own click), any open dialog about staying signed in is the one.
  const relaxed = ${relaxed ? 'true' : 'false'};
  const about = ${STAY_DIALOG.toString()};
  for (const old of document.querySelectorAll('[data-hexactra-stay-ok]')) old.removeAttribute('data-hexactra-stay-ok');
  const shown = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const textOf = (el) => ((el.tagName === 'INPUT' ? el.value : (el.innerText || el.textContent)) || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  for (const d of document.querySelectorAll(${JSON.stringify(DIALOGS)})) {
    if (!shown(d)) continue;
    if (relaxed ? !about.test(((d.innerText || d.textContent || '') + ' ' + (d.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').slice(0, 600)) : d.hasAttribute('data-hexactra-old-dialog') || d.closest('[data-hexactra-old-dialog]')) continue;
    for (const b of d.querySelectorAll('button, [role=button], input[type=button], input[type=submit], a[href]')) {
      const t = textOf(b);
      if (!shown(b) || b.disabled || t.length > 40 || never.test(t) || !ok.test(t)) continue;
      b.setAttribute('data-hexactra-stay-ok', '1');
      return { found: true };
    }
  }
  return { found: false };
})()`;
}

/** The selector `stayConfirmScript` marks. */
export const STAY_CONFIRM_SELECTOR = '[data-hexactra-stay-ok="1"]';

/** The selector `staySignInCoverScript` marks: the dialog's confirming button, or its close control. */
export const COVER_SELECTOR = '[data-hexactra-cover="1"]';

/**
 * After a click of the model's own (E58.28, #1287): whether the element it clicked is a "keep me signed in" box (the box, its label, or an
 * element holding one) that is ticked now. Returns `{ stay: true | false }`; no page text leaves the page.
 */
export function stayClickedScript(selector: string): string {
  return `/* hexactra:stay-clicked */(() => {
  const words = ${STAY_SIGNED_IN.toString()};
  const textOf = (el) => (el ? (el.innerText || el.textContent || '') : '').replace(/\\s+/g, ' ').trim().slice(0, 200);
  let el = null;
  try { el = document.querySelector(${JSON.stringify(selector)}); } catch { el = null; }
  if (!el) return { stay: false };
  const isBox = (n) => n && ((n.tagName === 'INPUT' && n.type === 'checkbox') || n.getAttribute('role') === 'checkbox');
  let box = isBox(el) ? el : (el.tagName === 'LABEL' && el.control) || el.querySelector('input[type=checkbox], [role=checkbox]') || (el.closest('label') && el.closest('label').control) || null;
  if (!isBox(box)) return { stay: false };
  const ticked = box.tagName === 'INPUT' ? box.checked : box.getAttribute('aria-checked') === 'true';
  if (!ticked) return { stay: false };
  const label = (box.id && document.querySelector('label[for="' + CSS.escape(box.id) + '"]')) || box.closest('label');
  const named = [box.getAttribute('aria-label') || '', textOf(label), textOf(box.parentElement), textOf(box.parentElement && box.parentElement.parentElement)];
  return { stay: named.some((t) => t.length <= 200 && words.test(t)) };
})()`;
}

/**
 * Before a sign-in is submitted (E58.28, #1287): is the control that submits it (the field's form's submit button, or the field itself)
 * covered by a dialog? The page's own hit test at its centre says. When it is:
 * - the dialog is about keeping the sign-in and a "keep me signed in" box on the page is ticked (our tick opened it): its confirming
 *   button ("Got it", "OK"; never "Cancel") is marked, `act: 'confirm'`;
 * - any other dialog: its own close control ("×", "Close", "Dismiss", "No thanks", "Cancel"; never "Accept", "Open" or "Allow") is
 *   marked, `act: 'close'`;
 * - neither: `act: null`.
 * Returns `{ covered: false }` or `{ covered: true, act, title }` (the dialog's name, at most 80 characters: what the model is told).
 */
export function signInCoverScript(fieldSelector: string): string {
  return `/* hexactra:sign-in-cover */(() => {
  const ok = ${STAY_CONFIRM.toString()};
  const never = ${STAY_NEVER.toString()};
  const about = ${STAY_DIALOG.toString()};
  const words = ${STAY_SIGNED_IN.toString()};
  const close = /^(\u00d7|\u2715|\u2716|x|close|dismiss|cancel|no,? thanks|not now|maybe later|skip)$/i;
  const named = /\\b(close|dismiss)\\b/i;
  const commits = /accept|allow|agree|open|install|subscribe|sign ?up|buy|pay/i;
  for (const old of document.querySelectorAll('[data-hexactra-cover]')) old.removeAttribute('data-hexactra-cover');
  const shown = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const flat = (t) => (t || '').replace(/\\s+/g, ' ').trim();
  const textOf = (el) => flat((el.tagName === 'INPUT' ? el.value : (el.innerText || el.textContent)) || el.getAttribute('aria-label') || '');
  let field = null;
  try { field = document.querySelector(${JSON.stringify(fieldSelector)}); } catch { field = null; }
  if (!field) return { covered: false };
  const form = field.form || field.closest('form');
  const signIn = /^(sign ?in|log ?in|continue|next|submit)\\b/i;
  const inForm = form ? [...form.querySelectorAll('button[type=submit], input[type=submit], button:not([type])')].filter((b) => shown(b) && !b.disabled) : [];
  const target = inForm.find((b) => signIn.test(textOf(b))) || inForm[0] || [...document.querySelectorAll('button, input[type=submit], [role=button]')].filter((b) => shown(b) && !b.disabled && !b.closest(${JSON.stringify(DIALOGS)})).find((b) => signIn.test(textOf(b))) || field;
  const r = target.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0) || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return { covered: false };
  const x = Math.min(Math.max(Math.round(r.left + r.width / 2), 0), innerWidth - 1);
  const y = Math.min(Math.max(Math.round(r.top + r.height / 2), 0), innerHeight - 1);
  const hit = document.elementFromPoint(x, y);
  if (!hit || hit === target || target.contains(hit) || (hit.closest('label') && hit.closest('label').control === target)) return { covered: false };
  // The dialog on top: the one that holds what was hit, else an open dialog (the hit was its backdrop), else the fixed layer on top.
  let dialog = hit.closest(${JSON.stringify(DIALOGS)});
  if (!dialog || dialog.contains(target)) dialog = [...document.querySelectorAll(${JSON.stringify(DIALOGS)})].find((d) => shown(d) && !d.contains(target)) || null;
  if (!dialog) for (let n = hit; n && n !== document.body && n !== document.documentElement; n = n.parentElement) if (getComputedStyle(n).position === 'fixed') dialog = n;
  if (!dialog || dialog.contains(target)) return { covered: false };
  const labelled = dialog.getAttribute('aria-labelledby');
  const heading = (labelled && document.getElementById(labelled)) || dialog.querySelector('h1, h2, h3, h4, [class*="title" i]');
  const title = (flat(dialog.getAttribute('aria-label')) || (heading ? textOf(heading) : '') || flat(dialog.innerText || dialog.textContent)).slice(0, 80);
  const buttons = [...dialog.querySelectorAll('button, [role=button], input[type=button], input[type=submit], a[href], [aria-label], [title]')].filter((b) => shown(b) && !b.disabled);
  const ticked = [...document.querySelectorAll('input[type=checkbox], [role=checkbox]')].some((box) => {
    const on = box.tagName === 'INPUT' ? box.checked : box.getAttribute('aria-checked') === 'true';
    if (!on) return false;
    const label = (box.id && document.querySelector('label[for="' + CSS.escape(box.id) + '"]')) || box.closest('label');
    return [box.getAttribute('aria-label') || '', label ? textOf(label) : '', box.parentElement ? textOf(box.parentElement) : ''].some((t) => t.length <= 200 && words.test(t));
  });
  if (ticked && about.test(flat(dialog.innerText || dialog.textContent).slice(0, 600))) {
    const yes = buttons.find((b) => { const t = textOf(b); return t.length <= 40 && ok.test(t) && !never.test(t); });
    if (yes) { yes.setAttribute('data-hexactra-cover', '1'); return { covered: true, act: 'confirm', title }; }
  }
  const shut = buttons.find((b) => {
    const t = textOf(b);
    const name = flat((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || ''));
    if (commits.test(t) || commits.test(name)) return false;
    return close.test(t) || named.test(name) || named.test(String(b.className || ''));
  });
  if (shut) { shut.setAttribute('data-hexactra-cover', '1'); return { covered: true, act: 'close', title }; }
  return { covered: true, act: null, title };
})()`;
}
