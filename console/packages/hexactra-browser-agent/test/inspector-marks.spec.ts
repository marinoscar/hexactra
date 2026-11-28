// The inspector marks (E55.1, #1105): with the policy's `elements: 'inspector'`, a page screenshot asks the fabric for deep marks, and the
// marks list says where a mark is (a web component, a frame, a cross-origin frame to click by position). Absent (every built-in): the
// capture call, the marks and their text are as before.
import { captureScreen, describeView, parseCoverage, parseMarks, type ScreenView } from '../src/vision';
import { observeRound } from '../src/round';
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
        return { id: 'op', state: 'succeeded' as const, result: { mime: 'image/jpeg', data: 'AAAA', marks: [], coverage: { marks: 3, capped: false, shadowRoots: 1, frames: 1, crossFrames: 0, extra: 'x' } } };
      },
    };
    const fabric = { raw: async () => new Response('') };
    const plain = await captureScreen(session, fabric, 's1', 'page');
    const deep = await captureScreen(session, fabric, 's1', 'page', { deep: true });
    expect(sent).toEqual([{ type: 'screenshot', marks: true }, { type: 'screenshot', marks: true, deep: true }]);
    expect(plain.coverage).toBeUndefined();
    expect(deep.coverage).toEqual({ marks: 3, capped: false, shadowRoots: 1, frames: 1, crossFrames: 0 });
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
