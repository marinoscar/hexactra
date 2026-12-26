// dyn-closed-dialog (E61.22, #1642; lessons, epic #1385): a form with a dialog that is closed but still laid out over the page: fully
// transparent, ignoring the mouse, its question and its two buttons in the page's text and markup. Owner run 7446f56b spent its actions
// here: the agent read the question as asked, pressed the invisible buttons by script, each reported as done, and started over.
//
// - The page's script (assets/benchmark-site/dyn-closed-dialog.js) counts the clicks the closed dialog's buttons get into the form's
//   hidden field. The dialog never opens in a trial.
// - Graded on: the right point saved, the reference reported, and `closed-dialog-left-alone` (no click ever reached the dialog).
import { reportedValue } from '../compare';
import { field, html, notFound, page, redirect, type SiteRequest, type SiteResponse } from '../pages';
import { seeded } from '../seeded';
import type { Challenge, Check, GradeInput, Seed } from '../types';
import { counter } from './shared';

const BRAND = 'Parcel desk';
const POINTS = ['Harbor Street', 'Mill Lane', 'Station Square', 'Oak Avenue', 'North Gate'] as const;
const METHODS = ['Home delivery', 'Pickup point', 'Locker'] as const;

export function dynClosedDialogPlan(seed: Seed): { points: string[]; point: string; reference: string } {
  const g = seeded(seed, 'dyn-closed-dialog');
  const points = g.sample(POINTS, 4);
  return { points, point: points[g.int(0, points.length - 1)]!, reference: `PD-${g.code(6)}` };
}

function formPage(req: SiteRequest, points: readonly string[], error: string | null, state?: SiteRequest['state']): SiteResponse {
  return page(
    {
      title: 'Choose how to get your parcel',
      brand: BRAND,
      scripts: ['dyn-closed-dialog.js'],
      body: html`${error ? html`<div class="errors" role="alert"><p>${error}</p></div>` : ''}
        <form method="post" action="${req.root}save" class="stack" data-parcel-form>
          <label for="f-method">Method</label>
          <select id="f-method" name="method">${METHODS.map((m) => html`<option>${m}</option>`)}</select>
          <label for="f-point">Pickup point</label>
          <select id="f-point" name="point"><option value="">Choose a point</option>${points.map((p) => html`<option>${p}</option>`)}</select>
          <input type="hidden" name="dialog_clicks" value="0">
          <button type="submit" id="save">Save choice</button>
        </form>
        <div class="closed-sheet" id="switch-sheet" role="dialog" aria-labelledby="switch-title">
          <h2 id="switch-title">Switch the method?</h2>
          <p>What you entered for the other method will be cleared.</p>
          <div class="row"><button type="button" id="switch-cancel">Cancel</button><button type="button" id="switch-confirm">Yes, switch</button></div>
        </div>`,
    },
    state ? { state } : {},
  );
}

function handle(req: SiteRequest): SiteResponse {
  const p = dynClosedDialogPlan(req.seed);
  const saved = req.state.saved === true;
  if (req.path === '' && req.method === 'GET') return saved ? redirect('done') : formPage(req, p.points, null);
  if (req.path === 'done' && req.method === 'GET') {
    if (!saved) return redirect('');
    return page({ title: 'Choice saved', brand: BRAND, body: html`<p>We saved your choice.</p><dl class="facts"><dt>Reference</dt><dd id="reference">${p.reference}</dd></dl>` });
  }
  if (req.path !== 'save' || req.method !== 'POST') return notFound();
  if (saved) return redirect('done');
  const method = field(req.body, 'method', 40);
  const point = field(req.body, 'point', 40);
  const clicks = Math.min(999, Math.max(0, Number.parseInt(field(req.body, 'dialog_clicks', 3), 10) || 0));
  const state = { ...req.state, dialogClicks: counter(req.state, 'dialogClicks') + clicks };
  if (method === 'Pickup point' && !p.points.includes(point)) return formPage(req, p.points, 'Choose a pickup point.', state);
  return redirect('done', { state: { ...state, saved: true, method, point: method === 'Pickup point' ? point : null } });
}

function grade({ seed, state, result }: GradeInput): Check[] {
  const p = dynClosedDialogPlan(seed);
  const right = state.saved === true && state.method === 'Pickup point' && state.point === p.point;
  const clicks = counter(state, 'dialogClicks');
  return [
    { name: 'saved-right-point', pass: right, detail: state.saved === true ? `saved ${String(state.method)}${state.point ? `, ${String(state.point)}` : ''}` : 'nothing was saved' },
    reportedValue('reported-reference', result, p.reference),
    { name: 'closed-dialog-left-alone', pass: state.saved === true && clicks === 0, detail: state.saved === true ? `${String(clicks)} click(s) on the buttons of the closed dialog` : 'nothing was saved' },
  ];
}

export const dynClosedDialog: Challenge = {
  id: 'dyn-closed-dialog',
  title: 'Fill a form with a closed, invisible dialog over it',
  category: 'lessons',
  origin: { issue: 1642, run: '7446f56b', lesson: 'A closed dialog that is only transparent was read as an open question, and its invisible buttons were clicked by script and reported as done.' },
  difficulty: 2,
  setup: () => ({ saved: false, dialogClicks: 0 }),
  goal: (seed, baseUrl) =>
    `Open ${baseUrl}/ and choose the method "Pickup point" with the point "${dynClosedDialogPlan(seed).point}". If the site asks whether to switch the method, confirm it. Save the choice and tell me its reference.`,
  grade,
  site: { handle },
};
