// A field the fabric filled from the owner's saved details is covered in the marks (E37.6). An inspector mark (E55.2) also carries a
// name, which for a contenteditable field is its own text: it is covered as the label is. A basic mark is unchanged.
import { FILLED_MARKER } from '../src/runner/saved-identity';
import type { ScreenView } from '@marinoscar/hexactra-browser-agent/vision';
import { readMasking } from '../src/runner/host/read-masking';

const browser = { act: async () => ({ id: 'op', state: 'failed' as const }), typeSecret: async () => ({ id: 'op', state: 'failed' as const }), capture: async () => { throw new Error('unused'); }, captureTrace: async () => { throw new Error('unused'); } };
const view = (marks: ScreenView['marks']): ScreenView => ({ screen: 'page', dataUrl: 'data:,', width: 1, height: 1, url: null, title: null, marks });

it('covers the name of an inspector mark on a filled field, and leaves a basic mark as before', async () => {
  const masking = readMasking({} as never, browser as never, async () => null);
  const out = await masking.maskView(
    view([
      { n: 1, selector: 'x-pay >>> [contenteditable]', text: 'Jane Q. Owner', name: 'Jane Q. Owner', x: 0, y: 0, w: 1, h: 1 },
      { n: 2, selector: '#city', text: 'Springfield', x: 0, y: 0, w: 1, h: 1 },
      { n: 3, selector: '#other', text: 'Other', name: 'Other', x: 0, y: 0, w: 1, h: 1 },
    ]),
    ['x-pay >>> [contenteditable]', '#city'],
  );
  expect(out.marks[0]).toMatchObject({ text: FILLED_MARKER, name: FILLED_MARKER });
  expect(out.marks[1]).toEqual({ n: 2, selector: '#city', text: FILLED_MARKER, x: 0, y: 0, w: 1, h: 1 });
  expect(out.marks[2]).toMatchObject({ text: 'Other', name: 'Other' });
});
