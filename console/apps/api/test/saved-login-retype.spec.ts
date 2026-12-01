// A saved login's password typed again (E58.22, #1264): the owner's decision, up to 3 times a run, only on the address it was typed on.
import { MAX_PASSWORD_TYPINGS, loginKey, passwordTyping } from '../src/runner/saved-logins';

describe('passwordTyping (E58.22)', () => {
  const A = 'https://signin.att.com';
  const B = 'https://www.att.com';

  it('the first typing, then again on the same origin up to 3 in all', () => {
    expect(MAX_PASSWORD_TYPINGS).toBe(3);
    expect(passwordTyping({}, 'item-1', A)).toBe('first');
    expect(passwordTyping({ passwordTyped: [loginKey('item-1', A)] }, 'item-1', A)).toBe('again');
    expect(passwordTyping({ passwordTyped: [loginKey('item-1', A), loginKey('item-1', A)] }, 'item-1', A)).toBe('again');
    expect(passwordTyping({ passwordTyped: [loginKey('item-1', A), loginKey('item-1', A), loginKey('item-1', A)] }, 'item-1', A)).toBe('limit');
  });

  it('refused on another origin once typed', () => {
    expect(passwordTyping({ passwordTyped: [loginKey('item-1', A)] }, 'item-1', B)).toBe('other_origin');
  });

  it('another login is counted on its own', () => {
    expect(passwordTyping({ passwordTyped: [loginKey('item-1', A), loginKey('item-1', A), loginKey('item-1', A)] }, 'item-2', A)).toBe('first');
    // An item id that is a prefix of another is not confused with it.
    expect(passwordTyping({ passwordTyped: [loginKey('item-1', A)] }, 'item-10', A)).toBe('first');
  });
});
