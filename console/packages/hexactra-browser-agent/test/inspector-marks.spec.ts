// The inspector marks (E55.1, #1105): with the policy's `elements: 'inspector'`, a page screenshot asks the fabric for deep marks, and the
// marks list says where a mark is (a web component, a frame, a cross-origin frame to click by position). Absent (every built-in): the
// capture call, the marks and their text are as before.
import { captureScreen, describeView, parseCoverage, parseMarks, type ScreenView } from '../src/vision';
import { coverageOf, observeRound } from '../src/round';
import { fakeBrowserRun } from '../src/testing';

const view = (marks: ScreenView['marks']): ScreenView => ({ screen: 'page', dataUrl: 'data:image/jpeg;base64,AAAA', width: 800, height: 600, url: 'https://a.test/', title: 'A', marks });

describe('the capture', () => {
  it('asks for deep marks only in the inspector mode, and never for the desktop', async () => {
    const basic = fakeBrowserRun();
    await observeRound(basic.ctx);
    expect(basic.browser.captureOptions).toEqual([undefined]);

    const inspector = fakeBrowserRun({ policy: { elements: 'inspector' } });
    await observeRound(inspector.ctx);
    expect(inspector.browser.captureOptions).toEqual([{ deep: true }]);
    inspector.ctx.memory.look = 'desktop';
    await observeRound(inspector.ctx);
    expect(inspector.browser.captureOptions.at(-1)).toBeUndefined();
  });

  it('sends `deep` to the fabric only when asked, and keeps the coverage counts', async () => {
    const sent: Record<string, unknown>[] = [];
    const session = {
      act: async (_id: string, action: Record<string, unknown>) => {
        sent.push(action);
        return { id: 'op', state: 'succeeded' as const, result: { mime: 'image/jpeg', data: 'AAAA', marks: [], coverage: { marks: 3, capped: false, unnamed: 1, namedByChrome: 2, shadowRoots: 1, frames: 1, crossFrames: 0, extra: 'x' } } };
      },
    };
    const fabric = { raw: async () => new Response('') };
    const plain = await captureScreen(session, fabric, 's1', 'page');
    const deep = await captureScreen(session, fabric, 's1', 'page', { deep: true });
    expect(sent).toEqual([{ type: 'screenshot', marks: true }, { type: 'screenshot', marks: true, deep: true }]);
    expect(plain.coverage).toBeUndefined();
    expect(deep.coverage).toEqual({ marks: 3, capped: false, unnamed: 1, namedByChrome: 2, shadowRoots: 1, frames: 1, crossFrames: 0 });
    expect(parseCoverage('nope')).toBeNull();
  });
});

describe('the marks', () => {
  it('keep where a deep mark is, and add nothing to a basic one', () => {
    const marks = parseMarks([
      { n: 1, selector: '#a', x: 0, y: 0, w: 10, h: 10 },
      { n: 2, selector: 'x-c >>> button', x: 0, y: 0, w: 10, h: 10, shadow: true },
      { n: 3, selector: '#f >>> input', x: 0, y: 0, w: 10, h: 10, frame: 'same' },
      { n: 4, selector: 'iframe', x: 0, y: 0, w: 10, h: 10, frame: 'https://pay.test', shadow: 'yes' },
    ]);
    expect(marks[0]).toEqual({ n: 1, selector: '#a', x: 0, y: 0, w: 10, h: 10, tag: undefined, role: undefined, text: undefined });
    expect(marks[1]!.shadow).toBe(true);
    expect(marks[2]!.frame).toBe('same');
    expect(marks[3]).toMatchObject({ frame: 'https://pay.test' });
    expect(marks[3]!.shadow).toBeUndefined();
  });

  it('say where a deep mark is in the list, and list a basic mark as before', () => {
    const text = describeView(
      view([
        { n: 1, selector: '#menu', tag: 'button', text: 'Menu', x: 0, y: 0, w: 10, h: 10 },
        { n: 2, selector: 'body > x-c >>> button', tag: 'button', text: 'Send', x: 0, y: 0, w: 10, h: 10, shadow: true },
        { n: 3, selector: '#f >>> input', tag: 'input', x: 0, y: 0, w: 10, h: 10, frame: 'same' },
        { n: 4, selector: 'iframe', tag: 'iframe', x: 0, y: 0, w: 10, h: 10, frame: 'https://pay.test' },
      ]),
    );
    expect(text).toContain('[1] button "Menu" at 5,5 — #menu');
    expect(text).toContain('[2] button "Send" (in a web component) at 5,5 — body > x-c >>> button');
    expect(text).toContain('[3] input (in a frame) at 5,5 — #f >>> input');
    expect(text).toContain('[4] iframe (a frame from https://pay.test: click it by position) at 5,5');
  });
});

describe('names and states (E55.2)', () => {
  it('keep a well-formed name, type, placeholder and known states only', () => {
    const [m] = parseMarks([{ n: 1, selector: '#to', x: 0, y: 0, w: 10, h: 10, tag: 'input', name: ' To ', type: 'email', placeholder: 'Name or email', state: ['required', 'hacked', 'focused'] }]);
    expect(m).toMatchObject({ name: 'To', type: 'email', placeholder: 'Name or email', state: ['required', 'focused'] });
    const [bad] = parseMarks([{ n: 1, selector: '#x', x: 0, y: 0, w: 1, h: 1, type: 'Email"); drop', state: 'checked' }]);
    expect(bad!.type).toBeUndefined();
    expect(bad!.state).toBeUndefined();
  });

  it('list a mark by its accessible name, kind, placeholder and state', () => {
    const text = describeView(
      view([
        { n: 12, selector: 'x-c >>> button', tag: 'button', role: 'button', text: '', name: 'Send message', x: 0, y: 0, w: 10, h: 10, shadow: true },
        { n: 14, selector: '#to', tag: 'input', role: 'textbox', text: 'Name, phone number, or email', name: 'To', type: 'email', placeholder: 'Name, phone number, or email', state: ['required'], x: 0, y: 0, w: 10, h: 10 },
        { n: 15, selector: '#q', tag: 'input', role: 'searchbox', name: 'Search', type: 'search', placeholder: 'Search', x: 0, y: 0, w: 10, h: 10 },
      ]),
    );
    expect(text).toContain('[12] button "Send message" (in a web component) at 5,5');
    expect(text).toContain('[14] textbox[email] "To" (placeholder "Name, phone number, or email") required at 5,5 — #to');
    expect(text).toContain('[15] searchbox[search] "Search" at 5,5');
  });
});

describe('the mark coverage (E55.5)', () => {
  it('counts each page screenshot, in both modes, and not the desktop', async () => {
    const run = fakeBrowserRun();
    run.browser.marks = [
      { n: 1, selector: '#a', text: 'Go', x: 0, y: 0, w: 1, h: 1 },
      { n: 2, selector: 'x >>> b', name: 'Send', shadow: true, x: 0, y: 0, w: 1, h: 1 },
      { n: 3, selector: 'iframe', frame: 'https://pay.test', x: 0, y: 0, w: 1, h: 1 },
    ];
    await observeRound(run.ctx);
    run.ctx.memory.look = 'desktop';
    await observeRound(run.ctx);
    expect(run.store.coverage).toEqual([{ shots: 1, marks: 3, unnamed: 1, capped: 0, deep: 2, crossFrames: 1, namedByChrome: 0 }]);
  });

  it('takes the extension\'s own counts for the inspector marks', () => {
    const v = { ...view([]), coverage: { marks: 120, capped: true, unnamed: 0, namedByChrome: 4, shadowRoots: 1, frames: 0, crossFrames: 2 } };
    expect(coverageOf(v)).toEqual({ shots: 1, marks: 0, unnamed: 0, capped: 1, deep: 0, crossFrames: 2, namedByChrome: 4 });
  });
});
