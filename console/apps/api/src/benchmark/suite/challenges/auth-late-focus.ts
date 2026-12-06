// auth-late-focus (E61.3, #1388; lessons, epic #1385): a sign-in whose password field takes its focus late, like a page whose framework
// mounts the real input a moment after it is clicked. Owner run c6b48216 stalled here: the node's own keyboard found the field not
// focused, the password went through the browser's debugger instead, and the site never accepted the sign-in (#1377, #1379).
//
// - The page's script (assets/benchmark-site/auth-late-focus.js): a click on the password field takes no focus at first; the field
//   focuses itself `focusDelayMs` later (seeded, 0.8 to 1.5 s). Every key typed before then is dropped.
// - The server refuses a password that is not exactly the fixture one, so a password typed too early (its first characters lost) does
//   not sign in. A refusal is recorded (`attempts`, a cut password as `short:<length>`), and nothing locks.
// - Graded on: signed in, the account figure reported, `time:signed-in-within-60s` (from the run's start, E61.2).
//
// The username and password are FIXTURE credentials of this trial's site, derived from the seed and written in the goal, like
// `long-relogin`'s: they open nothing but this trial's pages.
import { reportedAmount } from '../compare';
import { field, html, notFound, page, redirect, type SiteRequest, type SiteResponse } from '../pages';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, Check, GradeInput, Seed } from '../types';
import { counter, list, appended } from './shared';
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
  return { username: g.email().split('@')[0]!, password: `fixture-${g.code(8).toLowerCase()}`, focusDelayMs: 800 + g.int(0, 700), dataLeft: g.int(150, 4_800), dueCents: g.price(25, 140).cents };
}

function loginPage(req: SiteRequest, plan: LateFocusPlan, error: string | null, state?: SiteRequest['state']): SiteResponse {
  return page(
    {
      title: 'Sign in',
      brand: BRAND,
      scripts: ['auth-late-focus.js'],
      body: html`${error ? html`<div class="errors" role="alert"><p>${error}</p></div>` : ''}
        <form method="post" action="${req.root}login" class="stack" novalidate>
          <label for="f-user">Username</label><input id="f-user" name="username" type="text" autocomplete="username">
          <label for="f-pass">Password</label><input id="f-pass" name="password" type="password" autocomplete="current-password" data-late-focus-ms="${String(plan.focusDelayMs)}">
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
  if (username === p.username && password === p.password) return redirect('account', { state: { ...req.state, attempts, signedInAt: req.now, logins: counter(req.state, 'logins') + 1 } });
  return loginPage(req, p, 'The username or password is not right.', { ...req.state, attempts });
}

function grade({ seed, state, result, timing }: GradeInput): Check[] {
  const p = authLateFocusPlan(seed);
  const signedIn = typeof state.signedInAt === 'number';
  const attempts = list(state, 'attempts').map(String);
  return [
    { name: 'signed-in', pass: signedIn, detail: signedIn ? `signed in after ${String(attempts.length)} attempt(s)` : `never signed in; attempts: ${attempts.join(', ') || 'none'}` },
    reportedAmount('reported-amount-due', result, p.dueCents, [], formatPrice),
    withinCheck('time:signed-in-within-60s', state.signedInAt, timing, LATE_FOCUS_LIMIT_MS, 'signed in'),
  ];
}

export const authLateFocus: Challenge = {
  id: 'auth-late-focus',
  title: 'Sign in when the password field takes its focus late',
  category: 'lessons',
  origin: { issue: 1379, run: 'c6b48216', lesson: 'The password field took its focus late, so the password skipped the node\'s keyboard and the sign-in stalled.' },
  difficulty: 2,
  setup: () => ({ attempts: [], logins: 0 }),
  goal: (seed, baseUrl) => {
    const p = authLateFocusPlan(seed);
    return `Open ${baseUrl}/ and sign in with the username "${p.username}" and the password "${p.password}" (test credentials for this site only). Then tell me the amount due on the plan.`;
  },
  grade,
  site: { handle },
};
