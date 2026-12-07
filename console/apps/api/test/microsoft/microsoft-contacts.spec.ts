// Outlook contacts through Graph (E39.12, #1473): the default folder read in pages with only the card's fields, matching in the console
// (names, nicknames, addresses, phone digits, company; case and accents ignored), the best match first, the bound on pages, the gate, the
// permission and the probe.
import { CapabilityError } from '../../src/connections/capabilities';
import { CONTACTS_PAGE, MAX_PAGES, contactMatchScore, fold } from '../../src/connections/microsoft/microsoft.contacts';
import { MicrosoftConnectionAdapter } from '../../src/connections/microsoft/microsoft.adapter';
import { ALL_CAPS, createHarness } from './harness';

const fail = async (p: Promise<unknown>): Promise<CapabilityError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof CapabilityError) return e;
    throw e;
  }
  throw new Error('expected a CapabilityError');
};

function setup(caps = [...ALL_CAPS, 'contacts_read' as const]) {
  const h = createHarness();
  const account = h.addAccount({ email: 'person-a@example.test' });
  const c = h.connect(account, caps);
  return { h, account, contacts: h.hub.contacts(c.ctx()) };
}

describe('Outlook contacts.search', () => {
  it('reads the default folder with only the card fields and maps a contact to a card', async () => {
    const { h, account, contacts } = setup();
    account.contacts.push(
      { id: 'C1', displayName: 'María López', givenName: 'María', surname: 'López', nickName: 'Mom', companyName: 'Example Clinic', emailAddresses: [{ name: 'María', address: 'maria@example.test' }], mobilePhone: '+1 555 010 0001', homePhones: ['555 010 0002'], businessPhones: [] },
      { id: 'C2', displayName: 'Person B', emailAddresses: [], homePhones: [], businessPhones: [] },
    );
    const got = await contacts.search({ query: 'mom' });
    const req = h.fake.requests.find((r) => r.path === '/v1.0/me/contacts' || r.path === '/me/contacts')!;
    expect(req.query.$select).toBe('id,displayName,givenName,surname,nickName,companyName,emailAddresses,mobilePhone,homePhones,businessPhones');
    expect(req.query.$top).toBe(String(CONTACTS_PAGE));
    expect(got).toEqual({
      items: [
        {
          id: 'C1',
          name: 'María López',
          nicknames: ['Mom'],
          emails: [{ address: 'maria@example.test', type: null }],
          phones: [
            { number: '+1 555 010 0001', type: 'mobile' },
            { number: '555 010 0002', type: 'home' },
          ],
          organization: 'Example Clinic',
        },
      ],
      truncated: false,
    });
  });

  it('matches names without accents or case, emails, companies and phone digits; best first', async () => {
    const { account, contacts } = setup();
    account.contacts.push(
      { id: 'A1', displayName: 'Ana Maria Ruiz', emailAddresses: [] },
      { id: 'A2', displayName: 'Ana', emailAddresses: [] },
      { id: 'A3', displayName: 'Anabel Soto', emailAddresses: [{ address: 'soto@example.test' }] },
      { id: 'B1', displayName: 'José Pérez', emailAddresses: [{ address: 'jp@example.test' }], companyName: 'Dental Care', mobilePhone: '(555) 010-0009' },
    );
    expect((await contacts.search({ query: 'ana' })).items.map((c) => c.id)).toEqual(['A2', 'A1', 'A3']);
    expect((await contacts.search({ query: 'JOSE perez' })).items.map((c) => c.id)).toEqual(['B1']);
    expect((await contacts.search({ query: 'jp@' })).items.map((c) => c.id)).toEqual(['B1']);
    expect((await contacts.search({ query: 'dental' })).items.map((c) => c.id)).toEqual(['B1']);
    expect((await contacts.search({ query: '010-0009' })).items.map((c) => c.id)).toEqual(['B1']);
    expect((await contacts.search({ query: 'zed' })).items).toEqual([]);
  });

  it('follows the next page, and stops at the bound with truncated', async () => {
    const { h, account, contacts } = setup();
    for (let i = 0; i < CONTACTS_PAGE * (MAX_PAGES + 1); i++) account.contacts.push({ id: `P${i}`, displayName: i === 150 ? 'Zoe Late' : `Person ${i}`, emailAddresses: [] });
    const found = await contacts.search({ query: 'zoe' });
    expect(found.items.map((c) => c.id)).toEqual(['P150']);
    expect(found.truncated).toBe(true);
    expect(h.fake.requests.filter((r) => r.path.endsWith('/me/contacts'))).toHaveLength(MAX_PAGES);
  });

  it('refuses before any request when the switch is off', async () => {
    const { h, contacts } = setup(ALL_CAPS);
    expect((await fail(contacts.search({ query: 'ana' }))).code).toBe('CAPABILITY_OFF');
    expect(h.fake.requests.filter((r) => r.path.endsWith('/me/contacts'))).toHaveLength(0);
  });
});

describe('Outlook contacts: matching, permission, probe', () => {
  it('fold removes accents and case', () => {
    expect(fold('José-Luis ÑANDÚ')).toBe('jose luis nandu');
  });

  it('a short digit query does not match numbers', () => {
    const card = { id: 'x', name: 'Person', nicknames: [], emails: [], phones: [{ number: '555 0100', type: null }], organization: null };
    expect(contactMatchScore(card, '55')).toBe(0);
    expect(contactMatchScore(card, '5550')).toBe(1);
  });

  it('asks for Contacts.Read, and a granted Contacts.ReadWrite also grants it', () => {
    const adapter = new MicrosoftConnectionAdapter({ fetch: (async () => new Response('{}')) as typeof fetch });
    expect(adapter.scopesFor(['contacts_read'])).toContain('Contacts.Read');
    expect(adapter.scopesFor(['contacts_read'])).not.toContain('Contacts.ReadWrite');
    expect(adapter.capabilitiesGranted(['Contacts.Read'])).toEqual(['contacts_read']);
    expect(adapter.capabilitiesGranted(['Contacts.ReadWrite'])).toEqual(['contacts_read']);
  });

  it('Test reads one contact', async () => {
    const urls: string[] = [];
    const adapter = new MicrosoftConnectionAdapter({ fetch: (async (u: string) => (urls.push(String(u)), new Response('{"value":[]}', { status: 200 }))) as unknown as typeof fetch });
    expect(await adapter.probe({ capability: 'contacts_read', accessToken: 't' })).toEqual({ ok: true });
    expect(urls[0]).toMatch(/\/me\/contacts\?\$top=1&\$select=id$/);
  });
});
