// The contacts tool (E64.40, #1616): who a person is, with their phone numbers and addresses. A read, so it asks nobody; without an account it
// looks in every account that has Contacts switched on. Its step keeps the name looked for and the count, never a number or an address. It
// authorises no call: the phone number gate reads the contacts itself (`contact-numbers.ts`).
import { z } from 'zod';

import { clip, defineRunnerTool, type RunnerTool } from '@marinoscar/hexactra-agent';
import type { Contact } from '../../../../connections/capabilities';
import { contactChoice, contactName, searchContacts } from '../../../../connections/contact-match';
import type { HostContext } from '../../context';
import { callConnection, noteCall, offers, pickConnection, recordStep, takeRead, wrapContent } from './support';

/** The most contacts one search shows. */
const MAX_HITS = 10;

const view = (c: Contact, account: string) => ({
  name: clip(contactName(c), 200),
  nickname: c.nickname ? clip(c.nickname, 100) : null,
  organization: c.organization ? clip(c.organization, 200) : null,
  account,
  phones: c.phones.slice(0, 10).map((p) => ({ number: clip(p.number, 60), label: p.label, choice: clip(contactChoice(c, p), 200) })),
  emails: c.emails.slice(0, 10).map((e) => ({ address: e.address, label: e.label })),
});

export const contactsSearch = defineRunnerTool({
  name: 'contacts_search',
  group: 'connection',
  family: 'accounts',
  description:
    "Find a person or business in the owner's contacts by name: their phone numbers and email addresses. Use it whenever the owner names someone to call, write or invite without giving the number or address; never look contacts up on a website. " +
    'To call one, pass the number to phone_call. When more than one person or number fits and the owner did not say which, ask the owner first (request_human, kind other, input choice) with the `choice` texts as they are.',
  parameters: z.object({
    name: z.string().min(1).max(200).describe('The name as the owner said it: a first name, a full name, a nickname or a business'),
    connection: z.string().max(100).nullable().describe('One account: its label or reference from connections_list. null: every account with contacts'),
  }),
  available: (ctx: HostContext) => offers(ctx, 'contacts_read'),
  execute: async (ctx: HostContext, a) => {
    const refused = await ctx.preflight();
    if (refused) return refused;
    const started = Date.now();
    const stepArgs = { name: ctx.ports.policy.mask(a.name), ...(a.connection ? { connection: a.connection } : {}) };
    const refs = a.connection ? [a.connection] : ctx.ext.connections.list.filter((c) => c.capabilities.includes('contacts_read')).map((c) => c.connectionId);
    const found: { contact: Contact; account: string }[] = [];
    const problems: string[] = [];
    for (const ref of refs) {
      const picked = await pickConnection(ctx, ref, 'contacts_read', false);
      if (!picked.ok) {
        problems.push(picked.text);
        continue;
      }
      noteCall(ctx, picked.live.provider, 'contacts_read', 'read');
      const got = await callConnection(ctx, { id: picked.live.id, label: picked.live.label, provider: picked.live.provider }, 'contacts', (c) => c.list());
      if (!got.ok) problems.push(got.text);
      else found.push(...got.value.contacts.map((contact) => ({ contact, account: picked.live.label })));
    }
    if (problems.length === refs.length) {
      const text = [...new Set(problems)].join(' ');
      await recordStep(ctx, 'contacts_search', started, stepArgs, false, text);
      return text;
    }
    const accountOf = new Map(found.map((f) => [f.contact, f.account]));
    const hits = searchContacts(found.map((f) => f.contact), a.name);
    const rows = hits.contacts.slice(0, MAX_HITS).map((c) => view(c, accountOf.get(c)!));
    const payload = {
      contacts: rows,
      ...(hits.contacts.length > MAX_HITS ? { more: hits.contacts.length - MAX_HITS } : {}),
      ...(hits.closest && rows.length > 0 ? { note: 'No contact has this whole name. These have a part of it: ask the owner whether they mean one of them.' } : {}),
      ...(rows.length === 0 ? { note: 'Nobody in the contacts fits this name. Try another spelling once, else ask the owner.' } : {}),
      ...(problems.length > 0 ? { problems } : {}),
    };
    const text = JSON.stringify(payload);
    const taken = takeRead(ctx, { chars: text.length });
    if (taken.refused || taken.cut) {
      await recordStep(ctx, 'contacts_search', started, stepArgs, false, 'a read cap of the run was reached');
      return taken.refused ?? 'Cap reached: this run may not read more through its connections. Work with what you have, or tell the owner.';
    }
    await recordStep(ctx, 'contacts_search', started, stepArgs, true, hits.closest ? `no exact match; ${rows.length} close` : `found ${hits.contacts.length} contact${hits.contacts.length === 1 ? '' : 's'}`);
    return wrapContent('contacts', payload);
  },
}) as unknown as RunnerTool<HostContext>;
