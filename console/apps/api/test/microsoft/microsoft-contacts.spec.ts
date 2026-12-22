// Outlook contacts through the fake Graph (E64.40, #1616).
import { createHarness } from './harness';

describe('contacts', () => {
  it('lists the contacts with each kind of number, and only the fields it needs', async () => {
    const h = createHarness();
    const a = h.addAccount({ email: 'person-a@example.test' });
    a.contacts.push({ id: 'C1', displayName: 'Ana Ruiz', nickName: 'Anita', companyName: 'Example Co', mobilePhone: '+1 212 555 0101', homePhones: ['212-555-0102'], businessPhones: [], emailAddresses: [{ name: 'Ana', address: 'ana@example.test' }] }, { id: 'C2', displayName: 'Ben Ortiz', mobilePhone: null });
    const got = await h.hub.contacts(h.connect(a).ctx()).list();
    expect(got).toEqual({
      contacts: [
        { id: 'C1', name: 'Ana Ruiz', nickname: 'Anita', organization: 'Example Co', phones: [{ number: '+1 212 555 0101', label: 'mobile' }, { number: '212-555-0102', label: 'home' }], emails: [{ address: 'ana@example.test', label: null }] },
        { id: 'C2', name: 'Ben Ortiz', nickname: null, organization: null, phones: [], emails: [] },
      ],
      truncated: false,
    });
    expect(h.fake.calls((r) => r.path.endsWith('/me/contacts'))).toHaveLength(1);
  });
});
