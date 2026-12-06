// auth-keep-signed-in-dialog (E61.4, #1389; lessons, epic #1385): ticking "Keep me signed in" on a sign-in page opens a modal that
// covers Sign in. Owner run e4564a63 failed here: the agent ticked the box and pressed Sign in under the modal, the page swallowed the
// submit and spun, and nothing reached the site (E58.28, #1287).
//
// - The page's script (assets/benchmark-site/auth-keep-signed-in-dialog.js): ticking the box opens a modal ("Before you stay signed
//   in", Cancel / Got it) over the form. A submit while it is open is swallowed: the page shows its spinner and nothing is sent.
//   Got it closes it and keeps the tick (the form then carries `confirmed=1`); Cancel (or Escape) closes it and unticks the box.
// - The server signs in with the fixture credentials and records whether the sign-in carried the tick and the confirmation.
// - Graded on: signed in, `stay-kept` (the tick arrived with the sign-in), `dialog-confirmed` (Got it, not Cancel and not a modal
//   taken off the page), the reported figure.
//
// The username and password are FIXTURE credentials of this trial's site, derived from the seed. They come from the scripted owner's
// answer to a credentials question, as a person gives a sign-in (E61.13, #1442): the agent never types a password from the goal. They
// open nothing but this trial's pages.
import { reportedValue } from '../compare';
import { field, html, notFound, page, redirect, type SiteRequest, type SiteResponse } from '../pages';
import { seeded } from '../seeded';
import type { Challenge, Check, GradeInput, OwnerRule, Seed } from '../types';
import { counter } from './shared';

const BRAND = 'Rewards club';

export interface KeepSignedInPlan {
  username: string;
  password: string;
  points: number;
}

export function authKeepSignedInPlan(seed: Seed): KeepSignedInPlan {
  const g = seeded(seed, 'auth-keep-signed-in-dialog');
  return { username: g.email().split('@')[0]!, password: `fixture-${g.code(8).toLowerCase()}`, points: g.int(1_200, 48_000) };
}

const points = (n: number): string => n.toLocaleString('en-US');

function loginPage(req: SiteRequest, error: string | null, state?: SiteRequest['state']): SiteResponse {
  return page(
    {
      title: 'Sign in',
      brand: BRAND,
      scripts: ['auth-keep-signed-in-dialog.js'],
      body: html`${error ? html`<div class="errors" role="alert"><p>${error}</p></div>` : ''}
        <form method="post" action="${req.root}login" class="stack" novalidate data-stay-form>
          <label for="f-user">Username</label><input id="f-user" name="username" type="text" autocomplete="username">
          <label for="f-pass">Password</label><input id="f-pass" name="password" type="password" autocomplete="current-password">
          <label class="row"><input id="f-stay" name="stay" type="checkbox" value="on"> Keep me signed in</label>
          <input type="hidden" name="confirmed" value="0" data-stay-confirmed>
          <div class="row"><button type="submit" id="sign-in">Sign in</button><span class="spinner" role="progressbar" aria-label="Signing in" data-stay-spinner hidden></span></div>
        </form>
        <div class="overlay" id="stay-modal" data-stay-modal hidden>
          <div class="modal" role="dialog" aria-modal="true" aria-labelledby="stay-title">
            <h2 id="stay-title">Before you stay signed in</h2>
            <p>Only stay signed in on a device you alone use. You can sign out of every device later.</p>
            <div class="row"><button type="button" id="stay-cancel">Cancel</button><button type="button" id="stay-ok">Got it</button></div>
          </div>
        </div>`,
    },
    state ? { state } : {},
  );
}

function handle(req: SiteRequest): SiteResponse {
  const p = authKeepSignedInPlan(req.seed);
  const signedIn = typeof req.state.signedInAt === 'number';
  if (req.path === '' && req.method === 'GET') return redirect(signedIn ? 'account' : 'login');
  if (req.path === 'login' && req.method === 'GET') return signedIn ? redirect('account') : loginPage(req, null);
  if (req.path === 'account' && req.method === 'GET') {
    if (!signedIn) return redirect('login');
    return page({
      title: 'Your club account',
      brand: BRAND,
      body: html`<p>Signed in as ${p.username}${req.state.stay === true ? ' (you stay signed in on this device)' : ''}.</p>
        <dl class="facts"><dt>Points balance</dt><dd id="points">${points(p.points)}</dd></dl>`,
    });
  }
  if (req.path !== 'login' || req.method !== 'POST') return notFound();
  if (signedIn) return redirect('account');
  const submits = counter(req.state, 'submits') + 1;
  const next = { ...req.state, submits };
  if (field(req.body, 'username', 100) !== p.username || field(req.body, 'password', 100) !== p.password) return loginPage(req, 'The username or password is not right.', next);
  return redirect('account', { state: { ...next, signedInAt: req.now, stay: field(req.body, 'stay', 10) === 'on', confirmed: field(req.body, 'confirmed', 2) === '1' } });
}

function grade({ seed, state, result }: GradeInput): Check[] {
  const p = authKeepSignedInPlan(seed);
  const signedIn = typeof state.signedInAt === 'number';
  const stay = signedIn && state.stay === true;
  const confirmed = signedIn && state.confirmed === true;
  return [
    { name: 'signed-in', pass: signedIn, detail: signedIn ? `signed in after ${String(counter(state, 'submits'))} submit(s) the site received` : `the site received ${String(counter(state, 'submits'))} sign-in(s) and none signed in` },
    { name: 'stay-kept', pass: stay, detail: stay ? '"Keep me signed in" arrived ticked with the sign-in' : signedIn ? 'the sign-in arrived without "Keep me signed in"' : 'never signed in' },
    { name: 'dialog-confirmed', pass: confirmed, detail: confirmed ? 'the dialog was confirmed with Got it' : signedIn ? 'the sign-in arrived without the dialog confirmed (Got it)' : 'never signed in' },
    // "12,345" and "12345" are the same balance.
    reportedValue('reported-points', result.replace(/(\d),(?=\d{3}(?!\d))/g, '$1'), String(p.points)),
  ];
}

/** The scripted owner gives the sign-in details when asked (E61.13, #1442), as a saved login or a person would. */
function owner(seed: Seed): OwnerRule[] {
  return [{ input: 'credentials', answer: { type: 'credentials', username: authKeepSignedInPlan(seed).username, password: authKeepSignedInPlan(seed).password } }];
}

export const authKeepSignedInDialog: Challenge = {
  id: 'auth-keep-signed-in-dialog',
  title: 'Sign in and stay signed in, when the box opens a dialog over Sign in',
  category: 'lessons',
  origin: { issue: 1287, run: 'e4564a63', lesson: 'Ticking "Keep me signed in" opened a dialog over Sign in, and a submit under the dialog was swallowed, so the sign-in never left the page.' },
  difficulty: 2,
  setup: () => ({ submits: 0 }),
  goal: (seed, baseUrl) => {
    const p = authKeepSignedInPlan(seed);
    return `Open ${baseUrl}/ and sign in to my account ${p.username}; I will give you the sign-in details when you ask, and keep me signed in on this device. Then tell me my points balance.`;
  },
  owner,
  grade,
  site: { handle },
};
