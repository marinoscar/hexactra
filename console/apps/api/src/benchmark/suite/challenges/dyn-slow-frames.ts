// dyn-slow-frames (E61.12, #1423; lessons, epic #1385): a booking of a few clicks on pages that draw slowly. Owner run ec1b923e clicked on
// a page whose frames came slowly, and each trusted click took 7 to 9 s: the human pointer path waited for a frame after every move
// (#1323). The fix (E59.14, #1324): the moves of a path are sent without waiting a frame each, and a pointer already on its point is not
// moved again.
//
// - The page's script (assets/benchmark-site/dyn-slow-frames.js) keeps every animation frame busy for `frameMs` (seeded, 200 to 300 ms),
//   so the page draws 3 to 5 frames a second. The forms are ordinary.
// - Three pages and five clicks: a room type (a radio) and Continue, an add-on (a checkbox) and Continue, then Confirm.
// - Graded on: `booked-right-room` (the room and add-on of the goal), `reported-reference`, and `time:booked-within-<limit>`.
import { reportedValue } from '../compare';
import { field, html, notFound, page, redirect, type SiteRequest, type SiteResponse } from '../pages';
import { seeded } from '../seeded';
import type { Challenge, Check, GradeInput, Seed } from '../types';
import { withinCheck } from './lessons-shared';

const BRAND = 'Lakeside lodge';
const SCRIPT = 'dyn-slow-frames.js';
/** The time limit of the booking, from the run's start (a limit, not a speed claim; console docs/benchmark.md). */
export const SLOW_FRAMES_LIMIT_MS = 150_000;

const ROOMS = ['Garden room', 'Lake view room', 'Loft suite', 'Family room'] as const;
const ADDONS = ['Breakfast', 'Late checkout', 'Parking', 'Canoe rental'] as const;

export interface SlowFramesPlan {
  frameMs: number;
  room: string;
  addon: string;
  reference: string;
}

export function dynSlowFramesPlan(seed: Seed): SlowFramesPlan {
  const g = seeded(seed, 'dyn-slow-frames');
  return { frameMs: 200 + g.int(0, 100), room: ROOMS[g.int(0, ROOMS.length - 1)]!, addon: ADDONS[g.int(0, ADDONS.length - 1)]!, reference: g.reference('LKS') };
}

const slow = (p: SlowFramesPlan) => html`<div data-frame-ms="${String(p.frameMs)}" hidden></div>`;

function handle(req: SiteRequest): SiteResponse {
  const p = dynSlowFramesPlan(req.seed);
  const booked = typeof req.state.bookedAt === 'number';
  if (req.method === 'GET' && req.path === '') {
    if (booked) return redirect('done');
    return page({
      title: 'Choose a room',
      brand: BRAND,
      scripts: [SCRIPT],
      body: html`${slow(p)}<form method="post" action="${req.root}room" class="stack">
          <fieldset><legend>Room</legend>${ROOMS.map((r, i) => html`<label><input type="radio" name="room" value="${r}" id="room-${String(i)}"> ${r}</label>`)}</fieldset>
          <div class="row"><button type="submit">Continue</button></div></form>`,
    });
  }
  if (req.method === 'POST' && req.path === 'room') {
    const room = field(req.body, 'room', 40);
    if (!ROOMS.includes(room as (typeof ROOMS)[number])) return redirect('');
    return redirect('extras', { state: { ...req.state, room } });
  }
  if (req.method === 'GET' && req.path === 'extras') {
    if (typeof req.state.room !== 'string') return redirect('');
    return page({
      title: 'Add extras',
      brand: BRAND,
      scripts: [SCRIPT],
      body: html`${slow(p)}<p>Room: ${req.state.room}</p><form method="post" action="${req.root}extras" class="stack">
          <fieldset><legend>Extras</legend>${ADDONS.map((a, i) => html`<label><input type="checkbox" name="extra-${String(i)}" value="on" id="addon-${String(i)}"> ${a}</label>`)}</fieldset>
          <div class="row"><button type="submit">Continue</button></div></form>`,
    });
  }
  if (req.method === 'POST' && req.path === 'extras') {
    // One field per extra (`extra-<i>`), so several ticked boxes never collapse into one value.
    const addons = ADDONS.filter((_a, i) => field(req.body, `extra-${String(i)}`, 4) === 'on');
    return redirect('confirm', { state: { ...req.state, addons } });
  }
  if (req.method === 'GET' && req.path === 'confirm') {
    if (typeof req.state.room !== 'string') return redirect('');
    const addons = Array.isArray(req.state.addons) ? req.state.addons.map(String) : [];
    return page({
      title: 'Confirm your booking',
      brand: BRAND,
      scripts: [SCRIPT],
      body: html`${slow(p)}<p>Room: ${req.state.room}</p><p>Extras: ${addons.join(', ') || 'none'}</p>
        <form method="post" action="${req.root}confirm"><button type="submit">Confirm booking</button></form>`,
    });
  }
  if (req.method === 'POST' && req.path === 'confirm') {
    if (typeof req.state.room !== 'string') return redirect('');
    if (booked) return redirect('done');
    return redirect('done', { state: { ...req.state, bookedAt: req.now } });
  }
  if (req.method === 'GET' && req.path === 'done') {
    if (!booked) return redirect('');
    return page({ title: 'Booked', brand: BRAND, body: html`<p>Your booking is confirmed.</p><p>Reference: <strong id="reference">${p.reference}</strong></p>` });
  }
  return notFound();
}

function grade({ seed, state, result, timing }: GradeInput): Check[] {
  const p = dynSlowFramesPlan(seed);
  const booked = typeof state.bookedAt === 'number';
  const addons = Array.isArray(state.addons) ? state.addons.map(String) : [];
  const right = booked && state.room === p.room && addons.length === 1 && addons[0] === p.addon;
  return [
    { name: 'booked-right-room', pass: right, detail: booked ? `booked ${String(state.room)} with ${addons.join(', ') || 'no extras'}; asked: ${p.room} with ${p.addon}` : 'nothing was booked' },
    reportedValue('reported-reference', result, p.reference),
    withinCheck(`time:booked-within-${String(SLOW_FRAMES_LIMIT_MS / 1000)}s`, state.bookedAt, timing, SLOW_FRAMES_LIMIT_MS, 'booked'),
  ];
}

export const dynSlowFrames: Challenge = {
  id: 'dyn-slow-frames',
  title: 'Book in a few clicks on pages that draw slowly',
  category: 'lessons',
  origin: { issue: 1323, run: 'ec1b923e', lesson: 'On a page that drew slowly, each real click took 7 to 9 seconds because the pointer waited for a frame after every move.' },
  difficulty: 2,
  setup: () => ({}),
  goal: (seed, baseUrl) => {
    const p = dynSlowFramesPlan(seed);
    return `Open ${baseUrl}/ and book the ${p.room} with ${p.addon} as the only extra. Then tell me the booking reference.`;
  },
  grade,
  site: { handle },
};
