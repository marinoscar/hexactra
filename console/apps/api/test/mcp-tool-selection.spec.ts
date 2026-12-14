// The tool-selection measurement of E64.20 (#1523) stays answerable: every request's expected tool is in the lean default list and in the
// list of before, the pinned old list still names real tools, and a perfect chooser scores 10 of 10. The measurement itself (a real model)
// is `npm run mcp:tool-selection --workspace=api`: never part of CI.
import { SELECTION_CASES, hitRate, newDefaultList, oldDefaultList, oldToolsExist } from './support/mcp-tool-selection';

describe('the tool-selection measurement (E64.20)', () => {
  it('ten cases, each answerable from both lists', () => {
    expect(SELECTION_CASES).toHaveLength(10);
    expect(oldToolsExist()).toBe(true);
    const lean = new Set(newDefaultList().map((t) => t.name));
    const old = new Set(oldDefaultList().map((t) => t.name));
    for (const c of SELECTION_CASES) {
      expect([c.request, c.expect.some((n) => lean.has(n))]).toEqual([c.request, true]);
      expect([c.request, c.expect.some((n) => old.has(n))]).toEqual([c.request, true]);
    }
    expect(newDefaultList().length).toBeLessThan(oldDefaultList().length);
  });

  it('scores a perfect chooser 10 of 10 and a wrong one 0', async () => {
    expect((await hitRate(newDefaultList(), async (_t, r) => SELECTION_CASES.find((c) => c.request === r)!.expect[0]!)).hits).toBe(10);
    expect((await hitRate(newDefaultList(), async () => null)).hits).toBe(0);
  });
});
