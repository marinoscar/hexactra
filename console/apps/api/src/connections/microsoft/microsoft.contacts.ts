// Outlook contacts through Microsoft Graph (E39.12, #1473): the `ContactsCapability` for a Microsoft account, read only, with the
// `Contacts.Read` permission (work, school and personal accounts).
//
// Graph has no name search on a user's own contacts (`$search` and `startswith` are documented for the directory's organizational
// contacts, not `/me/contacts`), so the console reads the default Contacts folder in pages of 100 (at most MAX_PAGES pages) with only
// the fields a card shows, and matches here: every word of the query must start a word of the name, the nickname, the organization
// or an address, ignoring case and accents; a query with 4 or more digits also matches a number by its digits. Best matches first.
// A larger address book is cut at the bound and the answer says so (`truncated`). Contacts in sub-folders are not read.
import { contactCardOf, contactPageSizeOf, type CapabilityContext, type ContactCard, type ContactQuery, type ContactResults, type ContactsCapability } from '../capabilities';
import { GraphClient, decodePageToken, encodePageToken } from './graph-client';

type G = Record<string, unknown>;

/** The fields of a contact read: nothing more than a card shows. */
export const CONTACT_FIELDS = 'id,displayName,givenName,surname,nickName,companyName,emailAddresses,mobilePhone,homePhones,businessPhones';
export const CONTACTS_PAGE = 100;
/** At most this many pages of the address book are read for one search (1,000 contacts). */
export const MAX_PAGES = 10;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Lower case, accents removed, anything that is not a letter or a digit a space: "José-Luis" is "jose luis". */
export const fold = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@.]+/gu, ' ')
    .trim();

const digits = (s: string): string => s.replace(/\D+/g, '');

/**
 * How well a card matches a query: 0 is no match. 3: the name is the query; 2: the name starts with it; 1: every word of the query
 * starts a word of the name, a nickname, the organization or an address, or the query's digits are part of a number.
 */
export function contactMatchScore(card: ContactCard, query: string): number {
  const q = fold(query);
  if (!q) return 0;
  const name = fold(card.name);
  if (name && name === q) return 3;
  if (name && name.startsWith(q)) return 2;
  const words = new Set([card.name, ...card.nicknames, card.organization ?? '', ...card.emails.map((e) => e.address)].flatMap((t) => fold(t).split(/[\s@.]+/)).filter(Boolean));
  const emails = card.emails.map((e) => e.address.toLowerCase());
  const terms = q.split(/\s+/);
  if (terms.every((t) => [...words].some((w) => w.startsWith(t)) || emails.some((a) => a.startsWith(t)))) return 1;
  const qd = digits(query);
  if (qd.length >= 4 && card.phones.some((p) => digits(p.number).includes(qd))) return 1;
  return 0;
}

function cardOf(c: G): ContactCard {
  const name = str(c.displayName) || [str(c.givenName), str(c.surname)].filter(Boolean).join(' ');
  const emails = (Array.isArray(c.emailAddresses) ? (c.emailAddresses as G[]) : []).map((e) => ({ address: e.address, type: null }));
  const phones = [
    ...(str(c.mobilePhone) ? [{ number: c.mobilePhone, type: 'mobile' }] : []),
    ...strings(c.homePhones).map((n) => ({ number: n, type: 'home' })),
    ...strings(c.businessPhones).map((n) => ({ number: n, type: 'work' })),
  ];
  return contactCardOf({ id: str(c.id), name, nicknames: [c.nickName], emails, phones, organization: c.companyName });
}

export class MicrosoftContacts implements ContactsCapability {
  constructor(
    private readonly g: GraphClient,
    private readonly ctx: CapabilityContext,
  ) {}

  async search(q: ContactQuery): Promise<ContactResults> {
    const size = contactPageSizeOf(q);
    const scored: { card: ContactCard; score: number; order: number }[] = [];
    let path = '/me/contacts';
    let query: Record<string, string> | undefined = { $top: String(CONTACTS_PAGE), $select: CONTACT_FIELDS, $orderby: 'displayName' };
    let cut = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (this.ctx.signal?.aborted) break;
      const res = (await this.g.json<G>(this.ctx, { op: 'contacts.list', method: 'GET', path, query, capability: 'contacts_read' })) ?? {};
      for (const c of (Array.isArray(res.value) ? res.value : []) as G[]) {
        if (!str(c.id)) continue;
        const card = cardOf(c);
        const score = contactMatchScore(card, q.query);
        if (score > 0) scored.push({ card, score, order: scored.length });
      }
      const next = encodePageToken(res['@odata.nextLink'], this.g.baseUrl);
      if (!next) break;
      if (page === MAX_PAGES - 1) {
        cut = true;
        break;
      }
      path = decodePageToken(next, '/me/contacts?');
      query = undefined;
    }
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    return { items: scored.slice(0, size).map((s) => s.card), truncated: cut || scored.length > size };
  }
}
