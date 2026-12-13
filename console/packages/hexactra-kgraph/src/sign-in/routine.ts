// Site sign-in routines (E59.1, #1292). Sign-in is the riskiest step of a run and the model is bad at it. For a site whose sign-in the owner's
// own runs have done cleanly, the harness replays the steps those runs took (the fields and controls, in order) without a model call per step;
// the model takes over only when the page does not match, with the step and the reason.
//
// A routine is built ONLY from server-recorded facts of a successful run (the run's steps: tool names, selectors, ok, the busy-wait notes),
// never from model text or page prose, the same rule as the Knowledge Graph's procedures. It holds no value: the saved login is named by its
// label, a code comes from the owner's mailbox or the saved login's authenticator at the moment of typing, and every action is a tool call of
// the run (`executeTool`: Stop, Pause, the gates, the trace). It types nothing but the saved login and such a code, and it clicks only
// controls whose recorded selector reads as a sign-in control (continue, sign in, verify, keep me signed in, send the code, skip); a selector
// with a payment, send, delete or sign-out word is refused. That is why a routine is active without the owner's approval (docs/kgraph-sign-in.md).
//
// This file imports nothing: the real-Chrome test of the Chrome extension loads it as it is.

export const SIGN_IN_ROUTINE_FORMAT = 1;

/** Most steps in one routine. */
export const ROUTINE_MAX_STEPS = 12;
/** How long a step's element is waited for: at least / at most (ms). */
export const ROUTINE_WAIT_MIN_MS = 8_000;
export const ROUTINE_WAIT_MAX_MS = 60_000;
/** How long the sign-in field is given to go away after the last step (ms). */
export const ROUTINE_SETTLE_MS = 5_000;
/** How long an optional control (a "skip", a dialog's button, a stay box) is looked for before it is passed over (ms). */
export const ROUTINE_OPTIONAL_MS = 2_000;
/** Longest selector kept. */
export const ROUTINE_SELECTOR_MAX = 500;

export type RoutineStepKind = 'username' | 'password' | 'login' | 'click' | 'email_code' | 'saved_code';

/** What a recorded click was for, read from its selector's words. A click whose selector reads as none of these is not part of a routine. */
export type ClickRole = 'continue' | 'submit' | 'verify' | 'stay' | 'dialog' | 'code_method' | 'send_code' | 'skip';

export interface RoutineStep {
  kind: RoutineStepKind;
  /** Where the step acts: the recorded selector first, then stable forms of it, then (for a field) the kind of field it is. */
  selectors: string[];
  /** A `login` step (both fields on one page): the password field's candidates; `selectors` are the username's. */
  passwordSelectors?: string[];
  /** A typing step: Enter is pressed after the last field. */
  submit?: boolean;
  /** A click: what the control is for. */
  role?: ClickRole;
}

export interface SignInRoutine {
  format: typeof SIGN_IN_ROUTINE_FORMAT;
  /** The registrable domain the routine signs in to (`att.com`). */
  site: string;
  /** The saved login the learned run used, by its label (never a value, never an id). */
  login: string | null;
  /** The second step the site asked for: none, a code by email, or the saved login's authenticator code. A code by text message is never in a routine. */
  code: 'none' | 'email' | 'authenticator';
  /** How long a step's element is waited for (ms): from the learned run's busy waits, bounded. */
  waitMs: number;
  steps: RoutineStep[];
}

/** One row of a run's recorded steps (`run_steps`), as the server wrote it: never page text, a typed value or the model's words. */
export interface RecordedStep {
  seq: number;
  /** `action`, `note`, `observe`, `handoff`, `browser`, `routing`, `finish`, `end`, ... */
  kind: string;
  action: string | null;
  args: Record<string, unknown> | null;
  ok: boolean;
  /** Read only for a `busy_wait` note's "Waited N s". */
  summary?: string | null;
}

export type LearnResult = { ok: true; routine: SignInRoutine } | { ok: false; reason: string };

// ---------------------------------------------------------------------------------------------------------------------------------------
// Words of a control

/**
 * Never clicked by a routine: a payment, a send, a deletion, a change of account, signing out. (`send code` is not a send.) Exported as
 * `NEVER_CLICK_WORDS` because the decision model's routine marks (E62.4, `@marinoscar/hexactra-browser-agent/decision`) exclude the same
 * words; that package may not import this one, so it holds a copy that `apps/api/test/architecture/never-click-words.spec.ts` pins equal.
 */
const NEVER = /(?<![a-z])(pay|buy|purchase|checkout|check-out|order|transfer|delete|remove|unsubscribe|subscribe|sign[-_ ]?out|signout|log[-_ ]?out|logout|close[-_ ]?account|autopay|enroll|donat|cancel|decline|reject|allow|agree|install|upgrade|share|post(?![a-z])|send(?![-_ ]?(?:a[-_ ]?)?(?:new[-_ ]?)?code))/i;

export const NEVER_CLICK_WORDS: RegExp = NEVER;

/** camelCase parts as separate words (`btnPay` → `btn-Pay`), so a word inside an identifier is still a word. */
const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2');

const ROLE_WORDS: ReadonlyArray<readonly [ClickRole, RegExp]> = [
  ['skip', /skip|not[-_ ]?now|later|remind/i],
  ['send_code', /(send|get|request|resend)[-_ ]?(?:a[-_ ]?)?(?:new[-_ ]?)?code/i],
  ['verify', /verif|confirm|validate/i],
  ['stay', /keep|stay|remember|trust|persist/i],
  ['dialog', /got[-_ ]?it|\bok\b|okay|dismiss|close/i],
  ['code_method', /e-?mail|sms|phone|method|otp|one[-_ ]?time/i],
  ['continue', /continue|next|proceed/i],
  ['submit', /sign[-_ ]?in|signin|log[-_ ]?in|login|submit|enter/i],
];

/** What a click's selector is for, or null: a selector with a never-word, or with no sign-in word, is not a routine's click. Pure. */
export function clickRole(selector: string): ClickRole | null {
  const s = words(String(selector ?? ''));
  if (!s || NEVER.test(s)) return null;
  for (const [role, re] of ROLE_WORDS) if (re.test(s)) return role;
  return null;
}

/** Roles of controls that may be absent on a later run (the site asked once, or remembers the choice): passed over when not found. */
const OPTIONAL_ROLES: ReadonlySet<ClickRole> = new Set(['skip', 'dialog', 'stay', 'code_method']);

// ---------------------------------------------------------------------------------------------------------------------------------------
// Selector candidates

const FIELD_FALLBACKS: Record<'username' | 'password' | 'code', readonly string[]> = {
  username: ['input[autocomplete="username"]', 'input[type="email"]', 'input[autocomplete="email"]', 'input[name*="user" i]', 'input[id*="user" i]', 'input[name*="email" i]', 'input[id*="email" i]', 'input[name*="login" i]', 'input[id*="login" i]'],
  password: ['input[type="password"]'],
  code: ['input[autocomplete="one-time-code"]', 'input[name*="code" i]', 'input[id*="code" i]', 'input[name*="otp" i]', 'input[inputmode="numeric"]', 'input[type="tel"]', 'input[type="number"]', 'input[type="text"]'],
};

/** The id an `#id` selector names, unescaped; null for any other selector. */
function idOf(selector: string): string | null {
  const m = /^#((?:\\.|[A-Za-z0-9_\- -￿])+)$/.exec(selector.trim());
  if (!m) return null;
  return m[1]!.replace(/\\([0-9a-fA-F]{1,6}\s?|[^0-9a-fA-F])/g, (_all, c: string) => (/^[0-9a-fA-F]/.test(c) ? String.fromCodePoint(parseInt(c.trim(), 16)) : c));
}

/** A React `useId` (`:r9:`, `«r9»`): it changes between page loads, so a selector built on it is kept only by its stable parts. */
const GENERATED_ID = /(:r[0-9a-z]+:|«r[0-9a-z]+»|:R[0-9A-Za-z]+:)/;

const attr = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/**
 * A recorded selector's candidates, most exact first: the selector itself; for an id with a generated part, its stable prefix and suffix
 * (`#\:r9\:-email` → `[id$="-email"]`); for a field, the kind of field it is (a password field, a one-time-code field). Pure.
 */
export function selectorCandidates(selector: string, field: 'username' | 'password' | 'code' | null): string[] {
  const out: string[] = [];
  const s = String(selector ?? '').trim();
  if (s && s.length <= ROUTINE_SELECTOR_MAX) out.push(s);
  const id = s ? idOf(s) : null;
  const gen = id ? GENERATED_ID.exec(id) : null;
  if (id && gen) {
    const prefix = id.slice(0, gen.index);
    const suffix = id.slice(gen.index + gen[0].length);
    const stable = `${prefix ? `[id^="${attr(prefix)}"]` : ''}${suffix ? `[id$="${attr(suffix)}"]` : ''}`;
    if (stable && (prefix.length >= 2 || suffix.length >= 2)) out.push(field ? `input${stable}` : stable);
  }
  if (field) out.push(...FIELD_FALLBACKS[field]);
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Learning

const READS = new Set(['saved_logins', 'elements', 'text', 'look', 'evaluate', 'wait_for', 'observe_elements', 'read_text', 'screenshot', 'connections_list', 'mail_search', 'mail_read', 'site_facts', 'skill_read', 'memory_recall']);
const NOTE_KINDS = new Set(['note', 'observe', 'routing', 'browser', 'guidance', 'plan']);

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** "Waited 8 s for the page to finish loading." → 8000. */
function waitedMs(summary: string | null | undefined): number {
  const m = /Waited (\d{1,4}) s/.exec(String(summary ?? ''));
  return m ? Number(m[1]) * 1000 : 0;
}

/**
 * The sign-in routine of one clean, successful run on `site`, or why there is none. The sign-in is the run's steps from its first saved-login
 * typing to its last sign-in step (the password, an emailed or authenticator code) and the sign-in controls clicked right after (verify,
 * skip, continue). Clean means: no question to a person before the sign-in ended; every action of it worked; nothing but saved-login typing,
 * codes and sign-in clicks (no typed text, no click by position, no navigation, no repeated password). Pure.
 */
export function learnSignInRoutine(input: { site: string; login: string | null; steps: readonly RecordedStep[] }): LearnResult {
  const steps = [...input.steps].sort((a, b) => a.seq - b.seq);
  const first = steps.findIndex((s) => s.kind === 'action' && s.action === 'sign_in_with_saved_login' && s.ok);
  if (first < 0) return { ok: false, reason: 'the run did not sign in with a saved login' };
  if (steps.slice(0, first).some((s) => s.kind === 'handoff')) return { ok: false, reason: 'the run asked a person before it signed in' };
  const out: RoutineStep[] = [];
  let typedPassword = false;
  let code: SignInRoutine['code'] = 'none';
  let waited = 0;
  const rest = steps.slice(first);
  let lastWasUnsubmittedPassword = false;
  for (const [i, s] of rest.entries()) {
    if (s.kind === 'handoff') {
      // A question after the sign-in (a payment, a choice) is the run's own business: the sign-in had ended.
      if (typedPassword) break;
      return { ok: false, reason: 'the run asked a person during the sign-in' };
    }
    if (s.kind === 'note' && s.action === 'busy_wait') {
      if (!s.ok) return { ok: false, reason: 'the sign-in kept loading' };
      waited = Math.max(waited, waitedMs(s.summary));
      continue;
    }
    if (s.kind === 'note' && (s.action === 'sign_in_retype' || s.action === 'sign_in_blocked')) return { ok: false, reason: 'the sign-in had to be retried' };
    if (NOTE_KINDS.has(s.kind)) continue;
    if (s.kind !== 'action') {
      if (typedPassword) break;
      return { ok: false, reason: `a ${s.kind} step during the sign-in` };
    }
    const action = s.action ?? '';
    if (READS.has(action)) continue;
    const afterUnsubmitted = lastWasUnsubmittedPassword;
    lastWasUnsubmittedPassword = false;
    const args = s.args ?? {};
    const signInStep = action === 'sign_in_with_saved_login' || action === 'type_email_code' || action === 'type_saved_code';
    if (!s.ok) {
      const ours = signInStep || (action === 'click' && clickRole(str(args.selector) ?? '') !== null);
      if (typedPassword && !ours) break;
      return { ok: false, reason: `${action} did not work during the sign-in` };
    }
    if (action === 'sign_in_with_saved_login') {
      if (args.retry === true) return { ok: false, reason: 'the sign-in had to be retried' };
      const user = str(args.username_selector);
      const pass = str(args.password_selector);
      if (typedPassword) return { ok: false, reason: 'the password was typed more than once' };
      if (!user && !pass) continue;
      if (user && out.some((o) => o.kind === 'username')) return { ok: false, reason: 'the username was typed more than once' };
      const submit = args.submit === true;
      if (user && pass) out.push({ kind: 'login', selectors: selectorCandidates(user, 'username'), passwordSelectors: selectorCandidates(pass, 'password'), submit });
      else if (user) out.push({ kind: 'username', selectors: selectorCandidates(user, 'username'), submit });
      else out.push({ kind: 'password', selectors: selectorCandidates(pass!, 'password'), submit });
      if (pass) typedPassword = true;
      lastWasUnsubmittedPassword = pass !== null && !submit;
      continue;
    }
    if (action === 'type_email_code' || action === 'type_saved_code') {
      if (!typedPassword) return { ok: false, reason: 'a code was typed before the password' };
      const sel = str(args.selector);
      if (!sel) return { ok: false, reason: 'a code step without its field' };
      out.push({ kind: action === 'type_email_code' ? 'email_code' : 'saved_code', selectors: selectorCandidates(sel, 'code'), submit: args.submit === true });
      code = action === 'type_email_code' ? 'email' : 'authenticator';
      continue;
    }
    if (action === 'click') {
      const sel = str(args.selector);
      const role = sel ? clickRole(sel) : null;
      if (!sel || !role) {
        // After the password, the first click that is not a sign-in control is the run's own work: the sign-in ended before it.
        if (typedPassword) break;
        return { ok: false, reason: 'a click during the sign-in that is not a sign-in control' };
      }
      out.push({ kind: 'click', selectors: selectorCandidates(sel, null), role });
      continue;
    }
    // A click by position or by mark right after a password typed without Enter, that the page answered by loading or by asking for a code,
    // submitted the sign-in: it is learned as the typing's own submit (Enter), never as a position (#1486). Server-recorded facts only.
    if ((action === 'click_at' || action === 'click_mark') && afterUnsubmitted && submittedByClick(rest, i)) {
      const typing = out[out.length - 1]!;
      out[out.length - 1] = { ...typing, submit: true };
      continue;
    }
    // Anything else (typed text, a click by position, a key, a navigation, a script, another account's tool): the sign-in ended before it, or
    // the run did something during it that a routine cannot repeat.
    if (typedPassword) break;
    return { ok: false, reason: `${action} during the sign-in` };
  }
  if (!typedPassword) return { ok: false, reason: 'the run never typed the saved password' };
  // Trailing clicks after the sign-in are kept only while they are sign-in controls (verify, skip, continue); the run's own clicks ended it.
  if (out.length > ROUTINE_MAX_STEPS) return { ok: false, reason: `the sign-in took more than ${ROUTINE_MAX_STEPS} steps` };
  const routine: SignInRoutine = {
    format: SIGN_IN_ROUTINE_FORMAT,
    site: input.site,
    login: input.login,
    code,
    waitMs: Math.min(ROUTINE_WAIT_MAX_MS, Math.max(ROUTINE_WAIT_MIN_MS, waited + 5_000)),
    steps: out,
  };
  const problems = routineProblems(routine);
  return problems.length ? { ok: false, reason: problems[0]! } : { ok: true, routine };
}

/** Whether the step after `rest[i]` shows a submitted sign-in: a page load that finished, or a code step. Reads and notes are skipped. */
function submittedByClick(rest: readonly RecordedStep[], i: number): boolean {
  for (const n of rest.slice(i + 1)) {
    if (n.kind === 'note' && n.action === 'busy_wait') return n.ok === true;
    if (NOTE_KINDS.has(n.kind)) continue;
    if (n.kind !== 'action') return false;
    if (READS.has(n.action ?? '')) continue;
    return n.ok === true && (n.action === 'type_email_code' || n.action === 'type_saved_code');
  }
  return false;
}

/** What makes a routine unusable, in words; empty when it is fine. The structural rules only (the host adds its sensitive-value check). Pure. */
export function routineProblems(r: SignInRoutine): string[] {
  const out: string[] = [];
  if (r.format !== SIGN_IN_ROUTINE_FORMAT) out.push('an unknown routine format');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(r.site)) out.push('the site is not a registrable domain');
  if (r.steps.length === 0 || r.steps.length > ROUTINE_MAX_STEPS) out.push(`a routine has 1 to ${ROUTINE_MAX_STEPS} steps`);
  if (!r.steps.some((s) => s.kind === 'password' || s.kind === 'login')) out.push('a routine types the saved password');
  for (const [i, s] of r.steps.entries()) {
    const all = [...s.selectors, ...(s.passwordSelectors ?? [])];
    if (s.selectors.length === 0) out.push(`step ${i + 1} has no selector`);
    if (all.some((x) => typeof x !== 'string' || x.length === 0 || x.length > ROUTINE_SELECTOR_MAX)) out.push(`step ${i + 1} has a selector that is empty or too long`);
    if (s.kind === 'click') {
      if (!s.role || clickRole(s.selectors[0]!) !== s.role) out.push(`step ${i + 1} clicks something that is not a sign-in control`);
      if (all.some((x) => NEVER.test(words(x)))) out.push(`step ${i + 1} clicks something that is not a sign-in control`);
    } else if (s.role) out.push(`step ${i + 1} is not a click but has a role`);
    if (s.kind === 'login' && !(s.passwordSelectors && s.passwordSelectors.length)) out.push(`step ${i + 1} has no password field`);
  }
  if (!submitsAfterPassword(r.steps)) out.push(NEVER_SUBMITS);
  return [...new Set(out)];
}

/** Why a routine that types the saved password and never submits it is refused (E61.18, #1485). */
export const NEVER_SUBMITS = 'the sign-in was submitted by an action a routine cannot repeat';

/** Clicks that move a sign-in on once the password is in: the page only shows them after a submit, or they are the submit. */
const SUBMITTING_ROLES: ReadonlySet<ClickRole> = new Set(['submit', 'continue', 'verify', 'code_method', 'send_code']);

/**
 * Whether the sign-in is submitted after its last password step (E61.18, #1485): the step itself presses Enter (`submit`), or a later step is
 * a code or a click that submits or only appears after a submit. A routine that only types (its run submitted by a click it cannot repeat,
 * such as one by position) can never sign in: on replay it types, waits and misses, and it would be learned again after it retires. Pure.
 */
function submitsAfterPassword(steps: readonly RoutineStep[]): boolean {
  let last = -1;
  steps.forEach((s, i) => {
    if (s.kind === 'password' || s.kind === 'login') last = i;
  });
  if (last < 0) return true; // No password step: another rule refuses it.
  if (steps[last]!.submit === true) return true;
  return steps.slice(last + 1).some((s) => s.kind === 'email_code' || s.kind === 'saved_code' || (s.kind === 'click' && s.role !== undefined && SUBMITTING_ROLES.has(s.role)));
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Replay

/** One action of a routine, as the host runs it (each one a tool call of the run, through `executeTool`). */
export type RoutineAction =
  | { kind: 'login'; username: string | null; password: string | null; submit: boolean }
  | { kind: 'click'; selector: string; role: ClickRole }
  | { kind: 'email_code'; selector: string; submit: boolean }
  | { kind: 'saved_code'; selector: string; submit: boolean };

export interface RoutineActResult {
  ok: boolean;
  /** The call ended the turn (Stop, Pause, a question to a person, a lost lease): the routine stops where it is. */
  ended?: boolean;
  /** The tool's answer (its first line is the reason of a mismatch). */
  text?: string;
}

/** What the host binds for a replay. */
export interface RoutinePorts {
  /** The first candidate that matches exactly one visible element, polling up to `waitMs`; null when none does. */
  find(selectors: readonly string[], waitMs: number): Promise<string | null>;
  /** Whether no candidate matches a visible element, polling up to `waitMs` for them to go. */
  gone(selectors: readonly string[], waitMs: number): Promise<boolean>;
  act(action: RoutineAction): Promise<RoutineActResult>;
}

export type RoutineReplay =
  | { kind: 'signed_in'; steps: number }
  | { kind: 'mismatch'; step: number; reason: string }
  | { kind: 'ended'; step: number };

const CLICK_WORDS: Record<ClickRole, string> = {
  continue: 'Continue',
  submit: 'Sign in',
  verify: 'Verify',
  stay: '"keep me signed in"',
  dialog: "dialog's",
  code_method: 'code method',
  send_code: '"send the code"',
  skip: 'Skip',
};

/** The words for a step in a mismatch reason: "the password field (#password)". Pure. */
export function describeStep(s: RoutineStep): string {
  const where = s.selectors[0] ? ` (${s.selectors[0].slice(0, 80)})` : '';
  switch (s.kind) {
    case 'username':
      return `the username field${where}`;
    case 'password':
      return `the password field${where}`;
    case 'login':
      return `the username and password fields${where}`;
    case 'email_code':
      return `the emailed code field${where}`;
    case 'saved_code':
      return `the authenticator code field${where}`;
    case 'click':
      return `the ${CLICK_WORDS[s.role ?? 'continue']} control${where}`;
  }
}

const firstLine = (t: string | undefined) => (String(t ?? '').split('\n')[0] ?? '').trim().slice(0, 200) || 'it did not work';

/**
 * Replays a routine through the host's ports: each step's element is found first (the recorded selector, then its stable forms), then acted
 * on; the next step's element appearing is the expected page change. An element that is not there ends the replay with the step and the
 * reason (the model takes over from that page), except an optional control (a skip, a dialog's button, a stay box, a code method the site
 * remembered) and a username the site remembered (its password field is already there). After the last step the sign-in field must go.
 * Nothing here calls a model. Pure orchestration.
 */
export async function replaySignInRoutine(routine: SignInRoutine, ports: RoutinePorts): Promise<RoutineReplay> {
  const steps = routine.steps;
  const passwordFields = [...new Set(steps.flatMap((s) => (s.kind === 'password' ? s.selectors : s.kind === 'login' ? (s.passwordSelectors ?? []) : [])))];
  let done = 0;
  // Whether the saved password was typed: after it, a step the site no longer shows (a code on a trusted device) may mean signed in already.
  let typed = false;
  for (const [i, step] of steps.entries()) {
    const n = i + 1;
    const next = steps[i + 1];
    let action: RoutineAction;
    if (step.kind === 'username') {
      const at = await ports.find(step.selectors, routine.waitMs);
      if (!at) {
        // The site remembered the username: its password page is already there.
        const pw = next && (next.kind === 'password' || next.kind === 'login') ? await ports.find(next.kind === 'login' ? (next.passwordSelectors ?? []) : next.selectors, 0) : null;
        if (pw) continue;
        return { kind: 'mismatch', step: n, reason: `${describeStep(step)} is not on the page` };
      }
      action = { kind: 'login', username: at, password: null, submit: step.submit === true };
    } else if (step.kind === 'password') {
      const at = await ports.find(step.selectors, routine.waitMs);
      if (!at) return { kind: 'mismatch', step: n, reason: `${describeStep(step)} is not on the page` };
      action = { kind: 'login', username: null, password: at, submit: step.submit === true };
    } else if (step.kind === 'login') {
      const pw = await ports.find(step.passwordSelectors ?? [], routine.waitMs);
      if (!pw) return { kind: 'mismatch', step: n, reason: `the password field (${(step.passwordSelectors ?? [])[0]?.slice(0, 80) ?? ''}) is not on the page` };
      const user = await ports.find(step.selectors, 0);
      action = { kind: 'login', username: user, password: pw, submit: step.submit === true };
    } else if (step.kind === 'email_code' || step.kind === 'saved_code') {
      const at = await ports.find(step.selectors, routine.waitMs);
      if (!at) {
        if (typed && (await signedInEarly(steps.slice(i + 1), passwordFields, ports))) return { kind: 'signed_in', steps: done };
        return { kind: 'mismatch', step: n, reason: `${describeStep(step)} is not on the page` };
      }
      action = { kind: step.kind, selector: at, submit: step.submit === true };
    } else {
      const role = step.role ?? 'continue';
      const optional = OPTIONAL_ROLES.has(role);
      const at = await ports.find(step.selectors, optional ? Math.min(ROUTINE_OPTIONAL_MS, routine.waitMs) : routine.waitMs);
      if (!at) {
        if (optional) continue;
        if (typed && (await signedInEarly(steps.slice(i + 1), passwordFields, ports))) return { kind: 'signed_in', steps: done };
        return { kind: 'mismatch', step: n, reason: `${describeStep(step)} is not on the page` };
      }
      action = { kind: 'click', selector: at, role };
    }
    const r = await ports.act(action);
    if (r.ended) return { kind: 'ended', step: n };
    if (!r.ok) return { kind: 'mismatch', step: n, reason: `${describeStep(step)}: ${firstLine(r.text)}` };
    if (action.kind === 'login' && action.password !== null) typed = true;
    done = n;
  }
  if (passwordFields.length && !(await ports.gone(passwordFields, ROUTINE_SETTLE_MS))) return { kind: 'mismatch', step: steps.length, reason: 'still on the sign-in page after the last step' };
  return { kind: 'signed_in', steps: done };
}

/**
 * After the password: the site did not show the next step (no code on a trusted device), the sign-in field is gone and no later step's
 * element is on the page either. Then the owner is signed in; otherwise it is a mismatch.
 */
async function signedInEarly(rest: readonly RoutineStep[], passwordFields: readonly string[], ports: RoutinePorts): Promise<boolean> {
  if (!(await ports.gone(passwordFields, 0))) return false;
  for (const s of rest) {
    if (s.kind === 'click' && OPTIONAL_ROLES.has(s.role ?? 'continue')) continue;
    if (await ports.find(s.selectors.slice(0, 2), 0)) return false;
  }
  return true;
}

/** The trace line of a replay: "Signed in with the routine for att.com (no model calls)" or "Routine did not match at step N: ...". Pure. */
export function replayLine(site: string, r: RoutineReplay): string {
  if (r.kind === 'signed_in') return `Signed in with the routine for ${site} (no model calls)`;
  if (r.kind === 'mismatch') return `Routine did not match at step ${r.step}: ${r.reason}`;
  return `The routine for ${site} stopped at step ${r.step}`;
}
