// How the node typed a saved login (E59.13, #1321): the sign-in step says it, once per method, and only a known word.
import { inputNote } from '../src/runner/host/tools/saved-logins';

describe('inputNote (E59.13)', () => {
  it('names the node keyboard, the browser keys or a script, once each', () => {
    expect(inputNote(['os', 'os'])).toBe(' (input: os)');
    expect(inputNote(['os', 'keys'])).toBe(' (input: os, keys)');
    expect(inputNote(['synthetic'])).toBe(' (input: synthetic)');
  });

  it('says nothing for an older node that does not report it, or an unknown word', () => {
    expect(inputNote([])).toBe('');
    expect(inputNote(['shell'])).toBe('');
  });
});

describe('inputNote: why the node keyboard was not used (#1369)', () => {
  it('names the reason code after the browser keys, once', () => {
    expect(inputNote(['keys', 'fallback:window_not_focused', 'fallback:window_not_focused'])).toBe(" (input: keys; not the node's keyboard and mouse: window_not_focused)");
  });

  it('says nothing more without a fallback, and drops a reason that is not a bare code', () => {
    expect(inputNote(['os'])).toBe(' (input: os)');
    expect(inputNote(['keys', 'fallback:Sign in now!'])).toBe(' (input: keys)');
    expect(inputNote(['fallback:pointer_missed'])).toBe('');
  });
});
