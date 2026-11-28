// What is at this point (E55.3, #1107): `inspect_at` is offered only with the policy's `elements: 'inspector'`, reads only (a reply may go
// on after it), and reads the element as the marks list does; `click_at` and `click_mark` then ask the fabric what they hit. Off (every
// built-in): no inspect_at, and a position click's action and text are as before.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { hitText } from '../src/inspect-text';
import { fakeBrowserRun } from '../src/testing';
import { clickAt, clickMark } from '../src/tools/click';
import { inspectAt } from '../src/tools/inspect';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = (run: Run, tool: unknown, args: unknown) => executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);
const SEND = { found: true, tag: 'button', role: 'button', name: 'Send message', selector: 'body > mw-composer >>> button[aria-label="Send message"]', shadow: true, box: { x: 440, y: 510, w: 40, h: 40 }, clickable: true };

describe('off (the default)', () => {
  it('does not offer inspect_at, and a position click sends and says what it always did', async () => {
    const run = fakeBrowserRun();
    expect(inspectAt.available!(run.ctx)).toBe(false);
    run.browser.results.set('click_at', { hit: SEND });
    expect(await call(run, clickAt, { x: 450, y: 520, button: 'left', double: false, modifiers: [], reason: 'send' })).toBe('ok');
    expect(run.browser.actions.at(-1)).toEqual({ type: 'click_at', x: 450, y: 520 });
  });
});

describe('inspector', () => {
  const inspector = () => fakeBrowserRun({ policy: { elements: 'inspector' } });

  it('offers inspect_at as a read that a reply may go on after', () => {
    const run = inspector();
    expect(inspectAt.available!(run.ctx)).toBe(true);
    expect(inspectAt.batch).toBe('fill');
    expect(inspectAt.commits).toBeUndefined();
  });

  it('reads the element at the point with its selector and box', async () => {
    const run = inspector();
    run.browser.results.set('inspect', SEND);
    const text = await call(run, inspectAt, { x: 450, y: 520 });
    expect(run.browser.actions.at(-1)).toEqual({ type: 'inspect', x: 450, y: 520 });
    expect(text).toBe('button "Send message" (in a web component) — selector body > mw-composer >>> button[aria-label="Send message"] — box 440,510 40×40 (center 460,530) — clickable');
    expect(run.store.rows().at(-1)).toMatchObject({ kind: 'action', action: 'inspect', ok: true, summary: 'button "Send message" (in a web component)' });
  });

  it('says when nothing is there, and that a cross-origin frame is clicked by position', async () => {
    expect(hitText({ found: false })).toMatch(/^nothing/);
    expect(hitText({ found: true, tag: 'iframe', frame: 'https://pay.example.test' })).toBe('a frame from https://pay.example.test: its content cannot be read from this page; click inside it by position (click_at)');
    expect(hitText({ found: true, tag: 'input', role: 'textbox', type: 'email', name: 'To', placeholder: 'Name or email', state: ['required'], frame: 'same', selector: '#f >>> #to', clickable: true })).toBe(
      'textbox[email] "To" required (in a frame) — placeholder "Name or email" — selector #f >>> #to — clickable',
    );
  });

  it('asks a position click and a mark click what they hit, and says it', async () => {
    const run = inspector();
    run.browser.results.set('click_at', { hit: SEND });
    expect(await call(run, clickAt, { x: 450, y: 520, button: 'left', double: false, modifiers: [], reason: 'send' })).toBe('ok — it hit button "Send message" (in a web component)');
    expect(run.browser.actions.at(-1)).toEqual({ type: 'click_at', x: 450, y: 520, report: true });
    run.ctx.ext.state.marks = new Map([[3, { n: 3, selector: '#s', x: 440, y: 510, w: 40, h: 40 }]]);
    await call(run, clickMark, { n: 3, double: false, reason: 'send' });
    expect(run.browser.actions.at(-1)).toEqual({ type: 'click_at', x: 460, y: 530, report: true });
  });
});
