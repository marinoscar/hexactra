// One list of never-click words (E62.4, #1399): the Knowledge Graph sign-in routine's (`NEVER_CLICK_WORDS`, E59.1) and the decision model's
// routine marks (`DECISION_NEVER_WORDS`, `@marinoscar/hexactra-browser-agent/decision`). The browser toolset may import only the harness, so
// it holds a copy; this spec, in the app that depends on both packages, fails the moment the two differ.
import { DECISION_NEVER_WORDS } from '@marinoscar/hexactra-browser-agent/decision';
import { NEVER_CLICK_WORDS } from '@marinoscar/hexactra-kgraph/sign-in';

describe('the never-click words', () => {
  it('the decision model excludes exactly the words the sign-in routine never clicks', () => {
    expect(DECISION_NEVER_WORDS.source).toBe(NEVER_CLICK_WORDS.source);
    expect(DECISION_NEVER_WORDS.flags).toBe(NEVER_CLICK_WORDS.flags);
  });

  it('the list fires on a payment, a send, a deletion and signing out, and not on sending a code', () => {
    for (const w of ['Pay', 'Send', 'Delete', 'Sign out', 'logout']) expect(DECISION_NEVER_WORDS.test(w)).toBe(true);
    expect(DECISION_NEVER_WORDS.test('Send code')).toBe(false);
  });
});
