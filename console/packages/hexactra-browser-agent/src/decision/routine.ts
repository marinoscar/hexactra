// Which marks the decision model may be offered (E62.4, #1399; decision record console/docs/decisions/decision-model.md, "Never
// commit-class"). Only a routine click: never a field (it never types), never a disabled control, never a mark in a cross-origin frame, and
// never a control the run's own rules treat as a commitment or a change of account:
// - the risk gate's verdict on the mark (`classifyTarget`, the confirmation gate's one table of commitments: payment, purchase, send,
//   delete, submit), and the gate's word list it falls back on when unsure (`riskyWordCategory`), read on every label;
// - the Knowledge Graph sign-in routine's never-click words (E59.1: a payment, send, delete, sign-out or account word), on the label and on
//   the selector, as the routine reads them;
// - a file chooser (`input[file]`): an upload is the files toolset's, never a click the decision model picks;
// - a submit control (E62.11, #1406): an `<input type=submit>` or `type=image`, and any label or selector that says submit, send,
//   confirm, place order or pay (`DECISION_SUBMIT_WORDS`). A `<button>`'s type and form are not in the mark list, so they are read from
//   the page when the decision model is about to click (`submitsOrCommits`, through `browserDecisionProfile`'s `stillRoutine`): a
//   `<button type=submit>`, a button a form submits by default, or anything the risk gate's table calls a commitment is the LLM's.
// Excluding is always the safe side: an excluded mark is the LLM's to click, through the same gates.
import { classifyTarget, riskyWordCategory, type TargetFacts } from '../policy';
import type { DecisionMark } from './marks';

/**
 * The Knowledge Graph sign-in routine's never-click words (`NEVER_CLICK_WORDS`, `@marinoscar/hexactra-kgraph/sign-in`). This package may
 * import only the harness, so it holds a copy; `console/apps/api/test/architecture/never-click-words.spec.ts` fails when the two differ.
 */
export const DECISION_NEVER_WORDS =
  /(?<![a-z])(pay|buy|purchase|checkout|check-out|order|transfer|delete|remove|unsubscribe|subscribe|sign[-_ ]?out|signout|log[-_ ]?out|logout|close[-_ ]?account|autopay|enroll|donat|cancel|decline|reject|allow|agree|install|upgrade|share|post(?![a-z])|send(?![-_ ]?(?:a[-_ ]?)?(?:new[-_ ]?)?code))/i;

/**
 * Words that make a control a submit for the decision model (E62.11): a bare "Submit", "Send", "Confirm", "Place order" or "Pay" goes to
 * the LLM, whatever the risk gate's phrase table says (it calls a bare "Submit" ordinary). Read on the label and the selector. Unlike
 * the never-click words, "Send code" is a send too: the decision model never sends anything.
 */
export const DECISION_SUBMIT_WORDS = /(?<![a-z])(submit|send|confirm|place[-_ ]?order|pay)(?![a-z])/i;

/** Input types that submit their form. */
const SUBMIT_INPUTS = new Set(['submit', 'image']);

/** camelCase parts as separate words (`btnPay` → `btn-Pay`), as the sign-in routine splits them. */
const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2');

/** Roles a click on which is an ordinary action. */
const CLICK_ROLES = new Set(['link', 'button', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'checkbox', 'radio', 'switch', 'treeitem', 'gridcell', 'summary']);
/** Tags the mark list names when the element has no explicit role. */
const CLICK_TAGS = new Set(['a', 'button', 'summary', 'option']);
/** Input types that are clicked, not typed into. */
const CLICK_INPUTS = new Set(['submit', 'button', 'image', 'checkbox', 'radio']);
const TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'option', 'label', 'div', 'span', 'li', 'td', 'th', 'img', 'svg']);

/** Whether the mark is a control a click acts on (a link, a button, a tab, a box to tick), not a field, a heading or text. */
export function clickableMark(m: DecisionMark): boolean {
  if (m.state.includes('disabled')) return false;
  if (m.role === 'input') return m.kind !== null && CLICK_INPUTS.has(m.kind);
  return CLICK_ROLES.has(m.role) || CLICK_TAGS.has(m.role);
}

/** Why a mark is not offered, or null when it is a routine click. Pure. */
export function excludedMarkReason(m: DecisionMark): 'not_clickable' | 'cross_frame' | 'file' | 'submit' | 'commit' | 'never_word' | null {
  if (m.kind === 'file') return 'file';
  if (!clickableMark(m)) return 'not_clickable';
  if (m.frame === 'cross') return 'cross_frame';
  if (m.kind !== null && SUBMIT_INPUTS.has(m.kind)) return 'submit';
  const tag = TAGS.has(m.role) ? m.role : null;
  if (classifyTarget({ label: m.label, role: tag ? null : m.role, tag, inputType: m.kind }).risky) return 'commit';
  if (riskyWordCategory(m.label) !== null) return 'commit';
  if (DECISION_NEVER_WORDS.test(words(m.label)) || DECISION_NEVER_WORDS.test(words(m.selector))) return 'never_word';
  if (DECISION_SUBMIT_WORDS.test(words(m.label)) || DECISION_SUBMIT_WORDS.test(words(m.selector))) return 'submit';
  return null;
}

/**
 * What the page says about the control under a mark, read just before a decision-model click (E62.11): true when it submits a form or
 * commits. A `<button type=submit>`, an `<input type=submit|image>`, a `<button>` with no type inside a form (its default action submits
 * the form: the describe script reports it as `submit`), a submit label, or anything `classifyTarget` (the risk gate's one table, which
 * decides when the click opens an intent) calls risky. Pure.
 */
export function submitsOrCommits(facts: TargetFacts): boolean {
  const tag = facts.tag?.trim().toLowerCase() ?? null;
  const type = facts.inputType?.trim().toLowerCase() ?? null;
  if (tag === 'button' && type !== 'button' && type !== 'reset' && type !== null) return true;
  if (tag === 'input' && type !== null && SUBMIT_INPUTS.has(type)) return true;
  if (facts.label && (DECISION_SUBMIT_WORDS.test(words(facts.label)) || DECISION_NEVER_WORDS.test(words(facts.label)) || riskyWordCategory(facts.label) !== null)) return true;
  return classifyTarget(facts).risky;
}

/** Whether the decision model may be offered this mark: a routine click (see the file's header). */
export function routineMark(m: DecisionMark): boolean {
  return excludedMarkReason(m) === null;
}
