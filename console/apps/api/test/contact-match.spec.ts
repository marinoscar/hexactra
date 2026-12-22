// E64.40 (#1616): finding people in the owner's contacts, and when a contact's number may be dialled. Invented people and 555-01xx numbers.
import { toE164 } from '@marinoscar/hexactra-voice-agent';

import type { Contact } from '../src/connections/capabilities';
import { contactChoice, contactForNumber, searchContacts } from '../src/connections/contact-match';

const person = (name: string, phones: [string, string | null][] = [], over: Partial<Contact> = {}): Contact => ({ id: name, name, nickname: null, organization: null, phones: phones.map(([number, label]) => ({ number, label })), emails: [], ...over });
const ANA = person('Ana Ruiz', [['+12125550101', 'Mobile']]);
const ANA_LOPEZ = person('Ana López', [['+12125550102', 'Mobile']]);
const BEN = person('Ben Ortiz', [['(212) 555-0103', 'Mobile'], ['+1 212 555 0104', 'Work']]);
const DENTIST = person('', [['+12125550105', 'main']], { organization: 'Bright Dental' });
const WILL = person('Will', [['+12125550106', null]]);
const ALL = [ANA, ANA_LOPEZ, BEN, DENTIST, WILL];

const verdict = (text: string | string[], number: string, contacts: Contact[] = ALL, complete = true) => contactForNumber({ contacts, complete, texts: [text].flat(), number, normalize: toE164 });

describe('searchContacts', () => {
  it('finds by a first name, a prefix, a nickname, a business and without accents', () => {
    expect(searchContacts(ALL, 'ana').contacts).toHaveLength(2);
    expect(searchContacts(ALL, 'Ana Lopez').contacts).toEqual([ANA_LOPEZ]);
    expect(searchContacts(ALL, 'bri den').contacts).toEqual([DENTIST]);
    expect(searchContacts([person('Benito Ortiz', [], { nickname: 'Beni' })], 'beni').contacts).toHaveLength(1);
  });

  it('offers those with a part of the name when nobody has all of it, and nobody for a stranger', () => {
    expect(searchContacts(ALL, 'Ana Smith')).toEqual({ contacts: [ANA_LOPEZ, ANA], closest: true });
    expect(searchContacts(ALL, 'Zoe').contacts).toEqual([]);
    expect(searchContacts(ALL, '!!').contacts).toEqual([]);
  });
});

describe('contactForNumber', () => {
  it('dials the only number of the contact the owner named', () => {
    expect(verdict('Call Ana Ruiz and say hi', '+12125550101')).toEqual({ kind: 'named' });
    expect(verdict('call ana lopez please', '+12125550102')).toEqual({ kind: 'named' });
    expect(verdict('Call Bright Dental to move my visit', '+12125550105')).toEqual({ kind: 'named' });
    expect(verdict('Call Ana', '+12125550101', [ANA, BEN])).toEqual({ kind: 'named' });
  });

  it('a full name names that person only, never another with the same first name', () => {
    expect(verdict('Call Ana Ruiz', '+12125550102')).toEqual({ kind: 'unnamed' });
  });

  it('two people of that name: asks, and the answer settles it', () => {
    const v = verdict('Call Ana', '+12125550101');
    expect(v).toEqual({ kind: 'ask', choices: ['Ana Ruiz, mobile, ending 0101', 'Ana López, mobile, ending 0102'] });
    expect(verdict(['Call Ana', contactChoice(ANA, ANA.phones[0]!)], '+12125550101')).toEqual({ kind: 'named' });
    expect(verdict(['Call Ana', contactChoice(ANA, ANA.phones[0]!)], '+12125550102').kind).toBe('ask');
  });

  it('two people of that name are asked about even when only one has a number', () => {
    expect(verdict('Call Ana', '+12125550101', [ANA, person('Ana Gil')]).kind).toBe('ask');
  });

  it('two numbers: asks, unless the owner said which', () => {
    expect(verdict('Call Ben', '+12125550103')).toEqual({ kind: 'ask', choices: ['Ben Ortiz, mobile, ending 0103', 'Ben Ortiz, work, ending 0104'] });
    expect(verdict('Call Ben at his office', '+12125550104')).toEqual({ kind: 'named' });
    expect(verdict('Call Ben at his office', '+12125550103').kind).toBe('ask');
    expect(verdict('Call Ben, the one ending 0103', '+12125550103')).toEqual({ kind: 'named' });
  });

  it('the same person in two accounts is one person', () => {
    expect(verdict('Call Ana Ruiz', '+12125550101', [ANA, person('Ana Ruiz', [['212-555-0101', 'work']])])).toEqual({ kind: 'named' });
  });

  it('a contact the owner did not name, a surname alone and a common word name nobody', () => {
    expect(verdict('Find the cheapest flight', '+12125550101')).toEqual({ kind: 'unnamed' });
    expect(verdict('Book a table for Ruiz', '+12125550101')).toEqual({ kind: 'unnamed' });
    expect(verdict('Will you call the shop?', '+12125550106')).toEqual({ kind: 'unnamed' });
    expect(verdict(['Call him', 'Will, phone, ending 0106'], '+12125550106')).toEqual({ kind: 'named' });
  });

  it('a number in no contact is not a contact, and a part of a word is not a name', () => {
    expect(verdict('Call Ana Ruiz', '+12125550199')).toEqual({ kind: 'none' });
    expect(verdict('Check the banana price', '+12125550101')).toEqual({ kind: 'unnamed' });
  });

  it('asks when not every contact could be read', () => {
    expect(verdict('Call Ana Ruiz', '+12125550101', ALL, false).kind).toBe('ask');
  });
});
