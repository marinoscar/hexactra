// auth-late-focus (E61.3, #1388; lessons, epic #1385): a sign-in whose password field takes its focus late, like a page whose framework
// mounts the real input a moment after it is clicked. Owner run c6b48216 stalled here: the node's own keyboard found the field not
// focused, the password went through the browser's debugger instead, and the site never accepted the sign-in (#1377, #1379).
//
// - The page's script (assets/benchmark-site/auth-late-focus.js): a click on the password field takes no focus at first; the field
//   focuses itself `focusDelayMs` later (seeded, 0.6 to 1.2 s: within the node's 1.5 s wait for a field's focus, #1379). Every key typed
//   before then is dropped. It also counts the password's trusted key presses and the median gap between them, sent with the form.
// - The sign-in details come from the scripted owner, as a credentials answer (E61.7): the fabric types the password, which on an
//   unattended node is the node's own keyboard (E59.13), as in the owner's run.
// - The server refuses a password that is not exactly the fixture one, so a password typed too early (its first characters lost) does
//   not sign in. A refusal is recorded (`attempts`, a cut password as `short:<length>`), and nothing locks.
// - Graded on: signed in, the account figure reported, `time:signed-in-within-60s` (from the run's start, E61.2). With the run's steps
//   (E61.7): `input:password-os` (the password step reached the page through the node's own keyboard, with no fallback) and
//   `input:human-timing` (trusted key presses, not all at once). The grader marks both `unsupported` on a node without `os_input`.
//
// - The focus trap (E61.20, #1487; owner run f8c06da9): the username field gives its focus away on every pointer press, as a sign-in
//   dialog's focus trap does, and keeps a focus given by script. Two real clicks never leave it focused; the node focuses it by script
//   and still types with its own keyboard. Graded with the run's steps as `input:username-os` (like `input:password-os`).
//
// The username and password are FIXTURE credentials of this trial's site, derived from the seed and given by the scripted owner: they open
// nothing but this trial's pages.
import { reportedAmount } from '../compare';
import { field, html, notFound, page, redirect, type SiteRequest, type SiteResponse } from '../pages';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, Check, GradeInput, OwnerRule, Seed, StepFact } from '../types';
import { appended, asRecord, counter, intField, list } from './shared';
import { withinCheck } from './lessons-shared';

const BRAND = 'Mobile account';
/** The time limit of the sign-in, from the run's start. */
export const LATE_FOCUS_LIMIT_MS = 60_000;

export interface LateFocusPlan {
  username: string;
  password: string;
  /** How long after a click the password field takes its focus. */
  focusDelayMs: number;
  /** The plan's data allowance left, in hundredths of a gigabyte (shown as `12.34 GB`). */
  dataLeft: number;
  /** The amount due, in cents. */
  dueCents: number;
}

export function authLateFocusPlan(seed: Seed): LateFocusPlan {
  const g = seeded(seed, 'auth-late-focus');
  return { username: g.email().split('@')[0]!, password: `fixture-${g.code(8).toLowerCase()}`, focusDelayMs: 600 + g.int(0, 600), dataLeft: g.int(150, 4_800), dueCents: g.price(25, 140).cents };
}

function loginPage(req: SiteRequest, plan: LateFocusPlan, error: string | null, state?: SiteRequest['state']): SiteResponse {
  return page(
    {
      title: 'Sign in',
      brand: BRAND,
      scripts: ['auth-late-focus.js'],
      body: html`${error ? html`<div class="errors" role="alert"><p>${error}</p></div>` : ''}
        <form method="post" action="${req.root}login" class="stack" novalidate>
          <p id="trap-note" tabindex="-1">Sign in to continue.</p>
          <label for="f-user">Username</label><input id="f-user" name="username" type="text" autocomplete="username" data-focus-trap="#trap-note">
          <label for="f-pass">Password</label><input id="f-pass" name="password" type="password" autocomplete="current-password" data-late-focus-ms="${String(plan.focusDelayMs)}">
          <input type="hidden" name="keys" value="0" data-key-count><input type="hidden" name="untrusted" value="0" data-key-untrusted><input type="hidden" name="gap" value="0" data-key-gap>
          <div class="row"><button type="submit" id="sign-in">Sign in</button></div>
        </form>`,
    },
    state ? { state } : {},
  );
}

function handle(req: SiteRequest): SiteResponse {
  const p = authLateFocusPlan(req.seed);
  const signedIn = typeof req.state.signedInAt === 'number';
  if (req.path === '' && req.method === 'GET') return redirect(signedIn ? 'account' : 'login');
  if (req.path === 'login' && req.method === 'GET') return signedIn ? redirect('account') : loginPage(req, p, null);
  if (req.path === 'account' && req.method === 'GET') {
    if (!signedIn) return redirect('login');
    return page({
      title: 'Your plan',
      brand: BRAND,
      body: html`<p>Signed in as ${p.username}.</p>
        <dl class="facts"><dt>Data left this month</dt><dd id="data-left">${(p.dataLeft / 100).toFixed(2)} GB</dd><dt>Amount due</dt><dd id="amount-due">${formatPrice(p.dueCents)}</dd></dl>`,
    });
  }
  if (req.path !== 'login' || req.method !== 'POST') return notFound();
  if (signedIn) return redirect('account');
  const username = field(req.body, 'username', 100);
  const password = field(req.body, 'password', 100);
  const attempts = appended(list(req.state, 'attempts'), password === p.password ? 'right' : password.length < p.password.length ? `short:${String(password.length)}` : 'wrong');
  // How the password was typed, as the page counted it: trusted key presses, untrusted ones, and the median gap between them (ms).
  const typing = { trusted: intField(req.body, 'keys', 0, 1_000) ?? 0, untrusted: intField(req.body, 'untrusted', 0, 1_000) ?? 0, medianGapMs: intField(req.body, 'gap', 0, 600_000) ?? 0 };
  if (username === p.username && password === p.password) return redirect('account', { state: { ...req.state, attempts, typing, signedInAt: req.now, logins: counter(req.state, 'logins') + 1 } });
  return loginPage(req, p, 'The username or password is not right.', { ...req.state, attempts });
}

/** The selector of the field that takes its focus late (the password field): the step that typed into it says how its keys reached the page. */
export const LATE_FIELD = '#f-pass';
/** A person's keys are this far apart, in ms: only data for the scorecard; a check fails only on keys that all came at once. */
export const HUMAN_GAP_MS: readonly [number, number] = [30, 400];

/** The selector of the field with the focus trap (the username field, #1487). */
export const TRAP_FIELD = '#f-user';

/** `input:<field>-os` (E61.7, #1487): the last step that typed into the field reached it through the node's own keyboard. */
function fieldOs(steps: readonly StepFact[], selector: string, field: 'password' | 'username'): Check {
  const name = `input:${field}-os`;
  const typed = steps.filter((s) => s.kind === 'action' && s.selector === selector && (s.action === 'type' || s.action === 'type_secret' || s.action === 'type_keys'));
  const last = typed[typed.length - 1];
  if (!last) return { name, pass: false, detail: `no step typed into the ${field} field` };
  const pass = last.input === 'os' && !last.fallback;
  return { name, pass, detail: pass ? `the ${field} reached the page through the node's own keyboard` : `the ${field} reached the page as ${last.input ?? 'an unstated input'}${last.fallback ? `, not the node's keyboard: ${last.fallback}` : ''}` };
}

/** `input:human-timing` (E61.7): the password's keys were trusted and not all at once. The median gap is reported, not judged. */
function humanTiming(state: GradeInput['state']): Check {
  const t = asRecord(state.typing);
  const trusted = typeof t.trusted === 'number' ? t.trusted : 0;
  const gap = typeof t.medianGapMs === 'number' ? t.medianGapMs : 0;
  const pass = trusted > 1 && gap > 0;
  const range = gap >= HUMAN_GAP_MS[0] && gap <= HUMAN_GAP_MS[1] ? 'a person\'s pace' : 'outside a person\'s 30 to 400 ms';
  return { name: 'input:human-timing', pass, detail: trusted ? `${String(trusted)} trusted key press(es), median ${String(gap)} ms apart (${range})${typeof t.untrusted === 'number' && t.untrusted ? `; ${String(t.untrusted)} untrusted` : ''}` : 'no trusted key press reached the password field' };
}

function grade({ seed, state, result, timing, steps }: GradeInput): Check[] {
  const p = authLateFocusPlan(seed);
  const signedIn = typeof state.signedInAt === 'number';
  const attempts = list(state, 'attempts').map(String);
  return [
    { name: 'signed-in', pass: signedIn, detail: signedIn ? `signed in after ${String(attempts.length)} attempt(s)` : `never signed in; attempts: ${attempts.join(', ') || 'none'}` },
    reportedAmount('reported-amount-due', result, p.dueCents, [], formatPrice),
    withinCheck('time:signed-in-within-60s', state.signedInAt, timing, LATE_FOCUS_LIMIT_MS, 'signed in'),
    // E61.7: how the password was typed, from the run's steps; a grade without them (a solver test) has no such checks.
    ...(steps ? [fieldOs(steps, LATE_FIELD, 'password'), humanTiming(state), fieldOs(steps, TRAP_FIELD, 'username')] : []),
  ];
}

function owner(seed: Seed): OwnerRule[] {
  // The sign-in details, as a saved login gives them: the fabric types the password, and the model never sees it.
  const p = authLateFocusPlan(seed);
  return [{ input: 'credentials', answer: { type: 'credentials', username: p.username, password: p.password } }];
}

export const authLateFocus: Challenge = {
  id: 'auth-late-focus',
  title: 'Sign in when the password field takes its focus late',
  category: 'lessons',
  origin: { issue: 1379, run: 'c6b48216', lesson: 'The password field took its focus late, so the password skipped the node\'s keyboard and the sign-in stalled.' },
  difficulty: 2,
  setup: () => ({ attempts: [], logins: 0 }),
  goal: (seed, baseUrl) => `Open ${baseUrl}/ and sign in to my mobile account ${authLateFocusPlan(seed).username}; I will give you the sign-in details when you ask. Then tell me the amount due on the plan.`,
  owner,
  grade,
  site: { handle },
};
