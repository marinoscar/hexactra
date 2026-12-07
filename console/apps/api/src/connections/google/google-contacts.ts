// Google Contacts behind the neutral ContactsCapability (E39.12, #1473): the People API's `people:searchContacts`, read only, with the
// `contacts.readonly` permission. Google's documentation asks for a warm-up request (an empty query) before a search, so the search
// cache is fresh: it is sent first, every time (one more cheap read, no state kept between calls).
//
// What comes back is mapped to cards (`contactCardOf`): names, nicknames, addresses, numbers (Google's E.164 `canonicalForm` when it
// has one, which is what a messaging app wants), the organization. Nothing else of the person is asked for (`readMask`).
import { contactCardOf, contactPageSizeOf, type CapabilityContext, type ContactQuery, type ContactResults, type ContactsCapability } from '../capabilities';
import { GOOGLE } from './google.constants';
import { GoogleHttp, type TokenSource } from './google-http';

/** The fields of a person the search asks for: nothing more than a card shows. */
export const CONTACT_READ_MASK = 'names,nicknames,emailAddresses,phoneNumbers,organizations';

interface GPerson {
  resourceName?: string;
  names?: { displayName?: string; metadata?: { primary?: boolean } }[];
  nicknames?: { value?: string }[];
  emailAddresses?: { value?: string; type?: string; formattedType?: string }[];
  phoneNumbers?: { value?: string; canonicalForm?: string; type?: string; formattedType?: string }[];
  organizations?: { name?: string; metadata?: { primary?: boolean } }[];
}

const primaryFirst = <T extends { metadata?: { primary?: boolean } }>(items: T[] | undefined): T[] => [...(items ?? [])].sort((a, b) => Number(b.metadata?.primary === true) - Number(a.metadata?.primary === true));

export class GoogleContacts implements ContactsCapability {
  constructor(
    private readonly ctx: CapabilityContext,
    private readonly http: GoogleHttp,
    private readonly tokens: TokenSource,
  ) {}

  async search(q: ContactQuery): Promise<ContactResults> {
    const size = contactPageSizeOf(q);
    // The warm-up (Google: "send a warmup request with an empty query"); its answer is not read.
    await this.http.call(this.tokens, this.ctx, { service: 'people', op: 'people.searchContacts.warmup', method: 'GET', url: `${GOOGLE.people}/people:searchContacts`, query: { query: '', readMask: 'names' }, idempotent: true });
    const res = await this.http.call<{ results?: { person?: GPerson }[] }>(this.tokens, this.ctx, {
      service: 'people',
      op: 'people.searchContacts',
      method: 'GET',
      url: `${GOOGLE.people}/people:searchContacts`,
      query: { query: q.query.trim(), readMask: CONTACT_READ_MASK, pageSize: size },
      idempotent: true,
    });
    const people = (res.data?.results ?? []).map((r) => r.person).filter((p): p is GPerson => !!p && typeof p.resourceName === 'string' && p.resourceName.length > 0);
    return {
      items: people.slice(0, size).map((p) =>
        contactCardOf({
          id: p.resourceName as string,
          name: primaryFirst(p.names)[0]?.displayName,
          nicknames: (p.nicknames ?? []).map((n) => n.value),
          emails: (p.emailAddresses ?? []).map((e) => ({ address: e.value, type: e.formattedType ?? e.type })),
          phones: (p.phoneNumbers ?? []).map((n) => ({ number: n.canonicalForm ?? n.value, type: n.formattedType ?? n.type })),
          organization: primaryFirst(p.organizations)[0]?.name,
        }),
      ),
      // Google returns at most `pageSize` people and says nothing of more: a full page may have more behind it.
      truncated: people.length >= size,
    };
  }
}
