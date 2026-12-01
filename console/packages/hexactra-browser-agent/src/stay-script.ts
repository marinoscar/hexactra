// The page scripts of "stay signed in" (E58.9, E58.22): plain strings with no imports, so a real-Chrome test runs exactly these in a
// browser (apps/chrome-extension/tests/stay-modal-real-chrome.test.ts).


/** What a dialog is, for the confirmation of a "keep me signed in" box (E58.22). */
const DIALOGS = '[role=dialog], [role=alertdialog], dialog[open], [aria-modal="true"], .modal, [class*="modal" i]';

/** The words of the button that confirms that dialog ("Got it", "OK", "Continue"...). Only these, the whole label. */
export const STAY_CONFIRM = /^(got it|ok|okay|continue|yes|confirm|i understand|understood|accept|done)[.!]?$/i;
/** Words a confirming button never has: "Cancel" undoes the tick, so it is never pressed. */
export const STAY_NEVER = /cancel|close|dismiss|\bno\b|back|don.t|undo/i;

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
export function stayConfirmScript(): string {
  return `/* hexactra:stay-confirm */(() => {
  const ok = ${STAY_CONFIRM.toString()};
  const never = ${STAY_NEVER.toString()};
  for (const old of document.querySelectorAll('[data-hexactra-stay-ok]')) old.removeAttribute('data-hexactra-stay-ok');
  const shown = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const textOf = (el) => ((el.tagName === 'INPUT' ? el.value : (el.innerText || el.textContent)) || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  for (const d of document.querySelectorAll(${JSON.stringify(DIALOGS)})) {
    if (d.hasAttribute('data-hexactra-old-dialog') || d.closest('[data-hexactra-old-dialog]') || !shown(d)) continue;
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
