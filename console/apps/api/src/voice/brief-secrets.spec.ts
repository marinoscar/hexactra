// What a call brief may hold (E64.47, #1648): the details a call needs pass, a real secret does not. Every value is invented.
import { briefSecretIn } from './brief-secrets';

describe('the secret check of a call brief', () => {
  it.each([
    'His account phone is 555-010-0142',
    'The account is under (555) 010-0142, call back at +1 555 010 0142',
    'account phone 5550100142',
    'Reference estimate #855480683',
    "Yesterday's job number was 1743269",
    'Customer account number 123456789',
    'Order number 123456789012, tracking 9612345678',
    'Service address: 12 Example Drive, Springfield, TX 77000',
    'Email: pat@example.com',
    'The quote is $309.40 and the part is C7735A1000',
    'When asked for the PIN: use the saved value "Account PIN"',
    'More at https://example.com/orders/12',
  ])('allows %j', (text) => {
    expect(briefSecretIn(text)).toBeNull();
  });

  it.each([
    ['Pay with card 4111 1111 1111 1111.', 'card'],
    ['His SSN is 123-45-6789', 'ssn'],
    ['Routing number 021000021', 'routing'],
    ['The checking account is 000123456789', 'bank_account'],
    ['Bank account number: 12345678', 'bank_account'],
    ['IBAN GB82 WEST 1234 5698 7654 32', 'iban'],
    ['password: hunter22', 'key'],
    ['PIN: 4821', 'key'],
    ['security code = 123', 'key'],
    ['key sk-abcdefghijklmnop1234', 'token'],
    ['Use https://example.com/reset?code=abc123', 'link'],
  ])('refuses %j as %s', (text, kind) => {
    expect(briefSecretIn(text)).toBe(kind);
  });

  it('reads hostile input in linear time', () => {
    const t0 = Date.now();
    briefSecretIn('pin '.repeat(25_000) + '1'.repeat(1_000));
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
