// Google Contacts behind the neutral ContactsCapability (E64.40, #1616), through the People API with `contacts.readonly`.
//
// The whole address book is listed instead of calling `people:searchContacts`: that search answers from a cache Google asks clients to
// warm up first, so a first search can say "nobody" about a contact that exists. A full page is 1,000 people, so most accounts are one
// request. Only the fields the agent needs are asked for: names, nicknames, organisations, phone numbers and email addresses.
import { MAX_CONTACTS, type CapabilityContext, type Contact, type ContactList, type ContactsCapability } from '../capabilities';
import { GOOGLE } from './google.constants';
import { GoogleHttp, type TokenSource } from './google-http';

interface GPerson {
  resourceName?: string;
  names?: { displayName?: string }[];
  nicknames?: { value?: string }[];
  organizations?: { name?: string }[];
  phoneNumbers?: { value?: string; canonicalForm?: string; type?: string; formattedType?: string }[];
  emailAddresses?: { value?: string; type?: string }[];
}

const PERSON_FIELDS = 'names,nicknames,organizations,phoneNumbers,emailAddresses';
const FIELDS = 'nextPageToken,connections(resourceName,names(displayName),nicknames(value),organizations(name),phoneNumbers(value,canonicalForm,type,formattedType),emailAddresses(value,type))';
const PAGE = 1_000;
const PAGE_BYTES = 8 * 1024 * 1024;

const text = (v: string | undefined, max = 500): string => (v ?? '').trim().slice(0, max);

export function toContact(p: GPerson): Contact {
  return {
    id: p.resourceName ?? '',
    name: text(p.names?.[0]?.displayName),
    nickname: text(p.nicknames?.[0]?.value) || null,
    organization: text(p.organizations?.[0]?.name) || null,
    // `canonicalForm` is Google's E.164 of the number, when it could tell the country.
    phones: (p.phoneNumbers ?? []).map((n) => ({ number: text(n.canonicalForm || n.value, 100), label: text(n.formattedType || n.type, 100) || null })).filter((n) => n.number !== ''),
    emails: (p.emailAddresses ?? []).map((e) => ({ address: text(e.value, 320), label: text(e.type, 100) || null })).filter((e) => e.address !== ''),
  };
}

export class GoogleContacts implements ContactsCapability {
  constructor(
    private readonly ctx: CapabilityContext,
    private readonly http: GoogleHttp,
    private readonly tokens: TokenSource,
  ) {}

  async list(): Promise<ContactList> {
    const contacts: Contact[] = [];
    let pageToken: string | undefined;
    do {
      const res = await this.http.call<{ connections?: GPerson[]; nextPageToken?: string }>(this.tokens, this.ctx, {
        service: 'people',
        op: 'connections.list',
        method: 'GET',
        url: `${GOOGLE.people}/connections`,
        query: { personFields: PERSON_FIELDS, pageSize: PAGE, pageToken, fields: FIELDS },
        idempotent: true,
        maxBytes: PAGE_BYTES,
      });
      contacts.push(...(res.data?.connections ?? []).map(toContact));
      pageToken = res.data?.nextPageToken || undefined;
    } while (pageToken && contacts.length < MAX_CONTACTS);
    return { contacts: contacts.slice(0, MAX_CONTACTS), truncated: Boolean(pageToken) || contacts.length > MAX_CONTACTS };
  }
}
