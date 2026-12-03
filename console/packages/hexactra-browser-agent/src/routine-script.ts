// The page script of a sign-in routine's replay (E59.1, #1292): for each candidate selector of a step, how many visible elements match it.
// The server then takes the first candidate that matches exactly one (a field, a button), or knows the sign-in field is gone. Counts only:
// no page text, no value leaves the page. A selector the page cannot parse counts -1. The marker lets a test fabric recognise it (a read,
// not an action).
//
// This file imports nothing: the real-Chrome test of the Chrome extension loads it as it is.

export const ROUTINE_FIND_MARKER = '/* hexactra:routine-find */';

export function routineFindScript(selectors: readonly string[]): string {
  return `${ROUTINE_FIND_MARKER}(() => {
  const sels = ${JSON.stringify(selectors.slice(0, 30))};
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
    return true;
  };
  const counts = sels.map((sel) => {
    try { return [...document.querySelectorAll(sel)].filter(shown).length; } catch { return -1; }
  });
  return { counts };
})()`;
}

/** The index of the first candidate that matches exactly one visible element, or -1. Pure. */
export function firstSingle(counts: readonly number[]): number {
  return counts.findIndex((n) => n === 1);
}

/** Whether no candidate matches a visible element. Pure. */
export function noneShown(counts: readonly number[]): boolean {
  return counts.every((n) => n <= 0);
}
