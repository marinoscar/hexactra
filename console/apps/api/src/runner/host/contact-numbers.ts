// The numbers of the owner's contacts a run may dial (E64.40, #1616): bound to `VoiceExt.contactNumber`, asked by the phone number gate only
// for a number the owner did not write. The server reads the contacts itself at that moment, from the run's own accounts with Contacts
// switched on, and `contactForNumber` compares them with the owner's own text. Nothing the model said, and no result it was shown, is read.
// A read that fails is "not all of it": the owner is asked, never guessed for. No name or number reaches a log line.
import { toE164, type VoiceExt } from '@marinoscar/hexactra-voice-agent';

import type { Contact } from '../../connections/capabilities';
import { contactForNumber } from '../../connections/contact-match';
import type { SnapshotConnection } from '../../policies/policy-snapshot';
import type { HostDeps } from './deps';

const READ_TIMEOUT_MS = 20_000;

export function contactNumbers(d: Pick<HostDeps, 'connections' | 'log'>, s: { userId: string; runId: string; connections: readonly SnapshotConnection[]; texts: readonly string[] }): VoiceExt['contactNumber'] {
  const hub = d.connections;
  const accounts = s.connections.filter((c) => c.capabilities.includes('contacts_read'));
  if (!hub || accounts.length === 0) return undefined;
  return async (number) => {
    const contacts: Contact[] = [];
    let complete = true;
    await Promise.all(
      accounts.map(async (a) => {
        try {
          const got = await hub.contacts({ connectionId: a.connectionId, userId: s.userId, signal: AbortSignal.timeout(READ_TIMEOUT_MS) }).list();
          contacts.push(...got.contacts);
          if (got.truncated) complete = false;
        } catch (e) {
          complete = false;
          d.log.warn(`run ${s.runId}: the contacts of an account could not be read for the phone (${(e as { code?: string })?.code ?? 'error'})`);
        }
      }),
    );
    return contactForNumber({ contacts, complete, texts: s.texts, number, normalize: toE164 });
  };
}
