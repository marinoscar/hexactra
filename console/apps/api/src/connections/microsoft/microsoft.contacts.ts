// Outlook contacts through Microsoft Graph (E64.40, #1616): the `ContactsCapability` for a Microsoft account, with `Contacts.Read`.
// The whole default contacts folder is listed, 500 at a time, and the caller matches names (the same rule as Google).
import { MAX_CONTACTS, type CapabilityContext, type Contact, type ContactList, type ContactPhone, type ContactsCapability } from '../capabilities';
import { GraphClient, decodePageToken, encodePageToken } from './graph-client';

type G = Record<string, unknown>;

const FIELDS = 'id,displayName,nickName,companyName,mobilePhone,homePhones,businessPhones,emailAddresses';
const PAGE = 500;
const str = (v: unknown, max = 500): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function mapContact(c: G): Contact {
  const phones: ContactPhone[] = [
    { number: str(c.mobilePhone, 100), label: 'mobile' },
    ...list(c.homePhones).map((n) => ({ number: str(n, 100), label: 'home' })),
    ...list(c.businessPhones).map((n) => ({ number: str(n, 100), label: 'work' })),
  ];
  return {
    id: str(c.id, 2_048),
    name: str(c.displayName),
    nickname: str(c.nickName) || null,
    organization: str(c.companyName) || null,
    phones: phones.filter((p) => p.number !== ''),
    emails: list(c.emailAddresses).map((e) => ({ address: str((e as G | null)?.address, 320), label: null })).filter((e) => e.address !== ''),
  };
}

export class MicrosoftContacts implements ContactsCapability {
  constructor(
    private readonly g: GraphClient,
    private readonly ctx: CapabilityContext,
  ) {}

  async list(): Promise<ContactList> {
    const contacts: Contact[] = [];
    let next: string | null = null;
    do {
      const res: G = (await this.g.json<G>(this.ctx, { op: 'contacts.list', method: 'GET', path: next ? decodePageToken(next, '/me/contacts?') : '/me/contacts', query: next ? undefined : { $top: String(PAGE), $select: FIELDS }, capability: 'contacts_read' })) ?? {};
      contacts.push(...(list(res.value) as G[]).map(mapContact));
      next = encodePageToken(res['@odata.nextLink'], this.g.baseUrl);
    } while (next && contacts.length < MAX_CONTACTS);
    return { contacts: contacts.slice(0, MAX_CONTACTS), truncated: next !== null || contacts.length > MAX_CONTACTS };
  }
}
