// Matching people's names against the owner's contacts (E64.40, #1616). Pure functions, no network. Two questions, answered the same way
// whatever the provider:
//   * `searchContacts`: which contacts fit what the agent looks for (forgiving: a prefix, any order, accents and case ignored);
//   * `contactForNumber`: may this number be dialled because the owner's OWN TEXT names the contact it belongs to (strict). Only the number and
//     the owner's text go in, never the model's words, so nothing a page or an email says can choose who is called.
import type { Contact, ContactPhone } from './capabilities';

/** Lower case, without accents, split at anything that is not a letter or a digit. */
export const nameTokens = (text: string): string[] =>
  text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

const lastDigits = (number: string): string => number.replace(/\D/g, '').slice(-4);

/** How the owner knows a contact: the name, else the organisation. */
export const contactName = (c: Contact): string => c.name || c.organization || c.nickname || '';

/** One of a contact's numbers as the owner chooses it: `Ana Ruiz, mobile, ending 0199`. The gate reads the same words back from the answer. */
export const contactChoice = (c: Contact, p: ContactPhone): string => `${contactName(c)}, ${p.label?.toLowerCase() || 'phone'}, ending ${lastDigits(p.number)}`;

export interface ContactHits {
  contacts: Contact[];
  /** No contact has the whole name: these have a part of it. */
  closest: boolean;
}

/** The contacts that fit `query`, best first: every word starts a word of the name, nickname or organisation; else those with one whole word of it. */
export function searchContacts(contacts: readonly Contact[], query: string): ContactHits {
  const words = nameTokens(query);
  if (words.length === 0) return { contacts: [], closest: false };
  const scored = contacts.map((c) => {
    const own = nameTokens(`${c.name} ${c.nickname ?? ''} ${c.organization ?? ''}`);
    const whole = words.filter((w) => own.includes(w)).length;
    return { c, whole, all: words.every((w) => own.some((o) => o.startsWith(w))) };
  });
  const order = (list: typeof scored): Contact[] => list.sort((a, b) => b.whole - a.whole || contactName(a.c).localeCompare(contactName(b.c))).map((s) => s.c);
  const full = scored.filter((s) => s.all);
  if (full.length > 0) return { contacts: order(full), closest: false };
  return { contacts: order(scored.filter((s) => s.whole > 0)), closest: true };
}

/** Words that are also names. Alone they name nobody ("will you call", "may I"), so a contact called that is asked about. */
const COMMON = new Set(['will', 'may', 'can', 'the', 'my', 'me', 'her', 'him', 'them', 'and', 'or', 'for', 'to', 'in', 'on', 'at', 'a', 'an', 'is', 'call', 'phone', 'contact', 'contacts', 'google', 'el', 'la', 'los', 'las', 'de', 'del', 'mi', 'y', 'llama']);

/** Words the owner uses for a kind of number, by the label a contact carries. */
const KINDS: readonly (readonly string[])[] = [
  ['mobile', 'cell', 'cellphone', 'iphone', 'celular', 'movil'],
  ['home', 'house', 'casa'],
  ['work', 'office', 'business', 'trabajo', 'oficina'],
  ['main', 'principal'],
];

/**
 * The longest run of text words from `at` that names the person: the first word of the name, then later words of it in order ("Ana Ruiz" names
 * "Ana Maria Ruiz"). A run that starts later in the name (a surname, after a title) needs two words: a surname alone names nobody.
 * `chosen`: the text also holds the last digits of one of the person's numbers, so a word that is also a name is one here.
 */
function runLength(text: readonly string[], at: number, name: readonly string[], chosen: boolean): number {
  let best = 0;
  for (let start = 0; start < name.length; start += 1) {
    if (text[at] !== name[start]) continue;
    let length = 1;
    for (let from = start + 1; at + length < text.length; ) {
      const next = name.indexOf(text[at + length]!, from);
      if (next < 0) break;
      from = next + 1;
      length += 1;
    }
    if (length === 1 && (start > 0 || (!chosen && (name[start]!.length < 2 || COMMON.has(name[start]!))))) continue;
    best = Math.max(best, length);
  }
  return best;
}

export type ContactVerdict =
  /** The owner's text names this contact, and this is the one number it can mean. */
  | { kind: 'named' }
  /** The owner's text names the contact, but someone else or another number fits as well: the owner chooses among `choices`. */
  | { kind: 'ask'; choices: string[] }
  /** The number is a contact's, and the owner's text does not name them. */
  | { kind: 'unnamed' }
  /** The number is in no contact. */
  | { kind: 'none' };

export interface ContactNumberInput {
  contacts: readonly Contact[];
  /** Whether `contacts` is everything: with a part missing, somebody else could fit too. */
  complete: boolean;
  /** The owner's own text, one entry per message, value or answer. */
  texts: readonly string[];
  /** The number, normalised. */
  number: string;
  /** Normalises a contact's number to the form of `number`, or null when it can never be dialled. */
  normalize: (raw: string) => string | null;
}

/** Whether `number` may be dialled because the owner named the contact it belongs to. */
export function contactForNumber(q: ContactNumberInput): ContactVerdict {
  const people = q.contacts.map((c) => ({
    c,
    who: nameTokens(contactName(c)).join(' '),
    names: [nameTokens(c.name || c.organization || ''), nameTokens(c.nickname ?? '')].filter((n) => n.length > 0),
    phones: c.phones.map((p) => ({ p, e164: q.normalize(p.number) })),
  }));
  if (!people.some((x) => x.phones.some((p) => p.e164 === q.number))) return { kind: 'none' };
  const choices = new Set<string>();
  for (const raw of q.texts) {
    const text = nameTokens(raw);
    const spans = people.flatMap((person) => text.flatMap((_, at) => person.names.map((n) => ({ person, at, length: runLength(text, at, n, person.phones.some((p) => text.includes(lastDigits(p.p.number)))) })).filter((s) => s.length > 0)));
    // "Ana Ruiz" names Ana Ruiz, not every other Ana: a run inside a longer one counts for nothing.
    const kept = spans.filter((s) => !spans.some((o) => o.length > s.length && o.at <= s.at && o.at + o.length >= s.at + s.length));
    for (const s of kept) {
      const group = [...new Set(kept.filter((o) => o.at === s.at && o.length === s.length).map((o) => o.person))];
      const phones = group.flatMap((g) => g.phones.map((p) => ({ ...p, c: g.c })));
      if (!phones.some((p) => p.e164 === q.number)) continue;
      const only = (list: typeof phones): boolean => list.length > 0 && list.every((p) => p.e164 === q.number);
      // The owner chose the number by its last digits (the answer to a choice): that settles both who and which.
      if (only(phones.filter((p) => text.includes(lastDigits(p.p.number))))) return { kind: 'named' };
      const onePerson = new Set(group.map((g) => g.who)).size === 1;
      if (onePerson && q.complete) {
        if (only(phones)) return { kind: 'named' };
        const kinds = KINDS.filter((k) => k.some((w) => text.includes(w)));
        if (only(phones.filter((p) => kinds.some((k) => nameTokens(p.p.label ?? '').some((w) => k.includes(w)))))) return { kind: 'named' };
      }
      for (const p of phones) if (p.e164) choices.add(contactChoice(p.c, p.p));
    }
  }
  return choices.size > 0 ? { kind: 'ask', choices: [...choices].slice(0, 8) } : { kind: 'unnamed' };
}
