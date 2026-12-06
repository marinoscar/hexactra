// E62.3 (#1398): what a round showed the model, for the owner's opt-in masked record. The mark list as the round's input lists it, with
// the address cut to its path and a field's text (which can be its value) left out; the last screenshot's marks when the page did not change.
import { addressWithoutQuery, assembleRoundInput, observeRound, recordedMark, roundStateView } from '../src/round';
import { fakeBrowserRun } from '../src/testing';
import type { ScreenMark } from '../src/vision';

const MARKS: ScreenMark[] = [
  { n: 1, selector: 'a#bills', tag: 'a', role: 'link', text: 'Bills', x: 10, y: 10, w: 40, h: 20 },
  // A basic mark of a field falls back to its value: the record never keeps it.
  { n: 2, selector: 'input#pw', tag: 'input', text: 'hunter2-PLANTED', x: 10, y: 40, w: 100, h: 20 },
  { n: 3, selector: 'input#email', tag: 'input', type: 'email', name: 'Email', placeholder: 'you@example.test', text: 'typed@value.test', x: 10, y: 70, w: 100, h: 20 },
  { n: 4, selector: 'div#q', role: 'textbox', text: 'draft text', x: 10, y: 100, w: 100, h: 20 },
];

describe('the round record view', () => {
  it('cuts the query, fragment and credentials of an address', () => {
    expect(addressWithoutQuery('https://u:p@shop.example.test/account/bills?id=42&token=abc#top')).toBe('https://shop.example.test/account/bills');
    expect(addressWithoutQuery('not a url')).toBeNull();
    expect(addressWithoutQuery(null)).toBeNull();
  });

  it('keeps a field mark without its text, and any other mark as it is', () => {
    expect(recordedMark(MARKS[0]!)).toBe(MARKS[0]);
    expect(recordedMark(MARKS[1]!)).not.toHaveProperty('text');
    expect(recordedMark(MARKS[2]!)).toMatchObject({ name: 'Email', placeholder: 'you@example.test' });
    expect(recordedMark(MARKS[2]!)).not.toHaveProperty('text');
    expect(recordedMark(MARKS[3]!)).not.toHaveProperty('text');
  });

  it('is the mark list of the round input, with the address cut and no field value', async () => {
    const run = fakeBrowserRun();
    run.browser.url = 'https://shop.example.test/account?session=abc123';
    run.browser.marks = MARKS;
    const o = await observeRound(run.ctx);
    const input = JSON.stringify(assembleRoundInput('Goal', o, 'Steps used: 0.'));
    const view = roundStateView(run.ctx, o)!;
    expect(view.shown).toBe(true);
    expect(view.url).toBe('https://shop.example.test/account');
    expect(view.marks).toContain('[1] link "Bills"');
    expect(view.marks).toContain('[3] input[email] "Email" (placeholder "you@example.test")');
    // The same lines the model read, but never a field's text or the address's query.
    expect(input).toContain('hunter2-PLANTED');
    expect(view.marks).not.toContain('hunter2-PLANTED');
    expect(view.marks).not.toContain('typed@value.test');
    expect(view.marks).not.toContain('draft text');
    expect(view.marks).not.toContain('session=abc123');
    expect(view.marks!.startsWith('Attached: a screenshot of the page (800×600) at https://shop.example.test/account — Page.')).toBe(true);
  });

  it('a round with an unchanged page keeps the last marks, marked as not shown', async () => {
    const run = fakeBrowserRun({ policy: { screenshotWhen: 'on_change' } });
    run.browser.digests = ['aaaa0001'];
    run.browser.marks = MARKS;
    await observeRound(run.ctx);
    const second = await observeRound(run.ctx);
    expect(second.images).toEqual([]);
    const view = roundStateView(run.ctx, second)!;
    expect(view.shown).toBe(false);
    expect(view.marks).toContain('[1] link "Bills"');
  });

  it('a round that looked at nothing has no view', () => {
    const run = fakeBrowserRun();
    expect(roundStateView(run.ctx, { images: [], page: null, url: null })).toBeNull();
  });
});
