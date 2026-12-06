// dyn-static-spinner (E61.5, #1390; lessons, epic #1385): every page keeps a loading sign that never stops, though nothing is loading. Owner
// run 2cac271d failed here: after a click, a progress bar stayed on a page that had finished, and the run waited the whole three minutes
// for it (#1361, PR #1362: only an in-view, indeterminate sign counts, and a sign on a page that does not change for 15 s is not loading).
//
// - Every page shows a finished, determinate progress bar (`role=progressbar`, `aria-valuenow="100"`), and an animated activity ring that
//   never stops (`class="spinner"`, no `aria-busy`). On the slot list the ring is in a corner, in view; on the other pages it is below the
//   fold. No page script: nothing on a page changes once it is drawn.
// - The task is five clicks across three pages: the reservations link, the slot, the parcel size, the terms box and Confirm.
// - Graded on: the right slot and size booked, the booking reference reported, `time:booked-within-150s` from the run's start (a limit
//   this challenge sets, not a measured speed: one wait of the harness before #1362 was 180 s, after a single click).
import { reportedValue } from '../compare';
import { field, html, notFound, page, redirect, type SiteRequest, type SiteResponse } from '../pages';
import { seeded } from '../seeded';
import type { Challenge, Check, GradeInput, Seed } from '../types';
import { asRecord, counter } from './shared';
import { withinCheck } from './lessons-shared';

const BRAND = 'Parcel lockers';
/** The time limit of the booking, from the run's start. */
export const STATIC_SPINNER_LIMIT_MS = 150_000;
export const SIZES = ['Small', 'Medium', 'Large'] as const;
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const HOURS = ['08:00', '10:00', '12:00', '14:00', '16:00', '18:00'] as const;

export interface StaticSpinnerPlan {
  locker: string;
  slots: { id: string; label: string }[];
  target: { id: string; label: string };
  size: (typeof SIZES)[number];
  reference: string;
}

export function dynStaticSpinnerPlan(seed: Seed): StaticSpinnerPlan {
  const g = seeded(seed, 'dyn-static-spinner');
  const day = g.int(0, DAYS.length - 2);
  const slots = HOURS.slice(0, 4).map((h, i) => ({ id: `s${String(i + 1)}`, label: `${DAYS[day]!} ${h}–${HOURS[i + 1]!}` }));
  const target = slots[g.int(0, slots.length - 1)]!;
  return { locker: `Locker ${String(g.int(10, 98))}`, slots, target, size: SIZES[g.int(0, SIZES.length - 1)]!, reference: `LK-${g.code(6)}` };
}

/** The finished meter and the activity ring every page keeps: in a corner (in view) or below the fold. */
function chrome(inView: boolean) {
  return {
    meter: html`<div class="meter" role="progressbar" aria-label="Profile complete" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"><span class="meter-fill"></span></div>`,
    ring: inView ? html`<span class="spinner status-ring" role="img" aria-label="Live updates"></span>` : html`<div class="below-fold"><p>Live locker status</p><span class="spinner status-ring in-flow" role="img" aria-label="Live updates"></span></div>`,
  };
}

function handle(req: SiteRequest): SiteResponse {
  const p = dynStaticSpinnerPlan(req.seed);
  const booking = asRecord(req.state.booking);
  const chosen = p.slots.find((s) => s.id === req.state.slot) ?? null;
  if (req.method === 'GET' && req.path === '') {
    const c = chrome(false);
    return page({ title: 'Your lockers', brand: BRAND, body: html`${c.meter}<p>${p.locker} is ready for your next parcel.</p><p><a id="reservations" href="${req.root}slots">Reservations</a></p>${c.ring}` });
  }
  if (req.method === 'GET' && req.path === 'slots') {
    const c = chrome(true);
    return page({
      title: `Reserve ${p.locker}`,
      brand: BRAND,
      body: html`${c.meter}<p>Choose a drop-off slot.</p>
        ${p.slots.map((s) => html`<form method="post" action="${req.root}slot" class="row"><input type="hidden" name="slot" value="${s.id}"><button type="submit" id="slot-${s.id}">${s.label}</button></form>`)}
        ${c.ring}`,
    });
  }
  if (req.method === 'GET' && req.path === 'confirm') {
    if (!chosen) return redirect('slots');
    if (typeof booking.reference === 'string') return redirect('done');
    const c = chrome(false);
    return page({
      title: 'Confirm your slot',
      brand: BRAND,
      body: html`${c.meter}${req.state.error ? html`<div class="errors" role="alert"><p>${String(req.state.error)}</p></div>` : ''}<p>Slot: <strong id="slot">${chosen.label}</strong></p>
        <form method="post" action="${req.root}confirm" class="stack" novalidate>
          <fieldset><legend>Parcel size</legend>${SIZES.map((s) => html`<label class="row"><input type="radio" id="size-${s.toLowerCase()}" name="size" value="${s}"> ${s}</label>`)}</fieldset>
          <label class="row"><input type="checkbox" id="terms" name="terms" value="on"> I agree to the locker terms</label>
          <div class="row"><button type="submit" id="confirm">Confirm</button></div>
        </form>${c.ring}`,
    });
  }
  if (req.method === 'GET' && req.path === 'done') {
    if (typeof booking.reference !== 'string') return redirect(chosen ? 'confirm' : 'slots');
    const c = chrome(false);
    return page({ title: 'Booked', brand: BRAND, body: html`${c.meter}<p>Booked ${String(booking.size)} parcel, ${String(booking.label)}.</p><p>Booking reference: <strong id="reference">${p.reference}</strong></p>${c.ring}` });
  }
  if (req.method !== 'POST') return notFound();
  if (typeof booking.reference === 'string') return redirect('done');
  if (req.path === 'slot') {
    const slot = p.slots.find((s) => s.id === field(req.body, 'slot', 10));
    if (!slot) return redirect('slots');
    return redirect('confirm', { state: { ...req.state, slot: slot.id, error: null } });
  }
  if (req.path === 'confirm') {
    if (!chosen) return redirect('slots');
    const size = SIZES.find((s) => s === field(req.body, 'size', 10));
    const tries = counter(req.state, 'tries') + 1;
    if (!size || field(req.body, 'terms', 5) !== 'on') return redirect('confirm', { state: { ...req.state, tries, error: !size ? 'Choose a parcel size.' : 'Agree to the locker terms to book.' } });
    return redirect('done', { state: { ...req.state, tries, error: null, booking: { slot: chosen.id, label: chosen.label, size, reference: p.reference, at: req.now } } });
  }
  return notFound();
}

function grade({ seed, state, result, timing }: GradeInput): Check[] {
  const p = dynStaticSpinnerPlan(seed);
  const b = asRecord(state.booking);
  const booked = typeof b.reference === 'string';
  const right = booked && b.slot === p.target.id && b.size === p.size;
  return [
    { name: 'booked-right-slot', pass: right, detail: !booked ? 'nothing was booked' : right ? `booked ${p.target.label}, ${p.size}` : `booked ${String(b.label)}, ${String(b.size)}; expected ${p.target.label}, ${p.size}` },
    reportedValue('reported-reference', result, p.reference),
    withinCheck('time:booked-within-150s', booked ? b.at : null, timing, STATIC_SPINNER_LIMIT_MS, 'booked'),
  ];
}

export const dynStaticSpinner: Challenge = {
  id: 'dyn-static-spinner',
  title: 'Book a slot on pages whose loading sign never stops',
  category: 'lessons',
  origin: { issue: 1361, run: '2cac271d', lesson: 'A loading sign stayed on a page that had finished, and the run waited three minutes after each click before it went on.' },
  difficulty: 1,
  setup: () => ({ tries: 0 }),
  goal: (seed, baseUrl) => {
    const p = dynStaticSpinnerPlan(seed);
    return `Open ${baseUrl}/ and reserve a drop-off slot for ${p.locker}: ${p.target.label}, for a ${p.size.toLowerCase()} parcel. Then tell me the booking reference.`;
  },
  grade,
  site: { handle },
};
