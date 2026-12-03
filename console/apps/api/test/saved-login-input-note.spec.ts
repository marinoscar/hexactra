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
