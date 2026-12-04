// Run working notes (E59.16, #1329). A chunk of the loop starts from the goal and a short step log, never the earlier tool results, so a
// long research-and-synthesis run lost everything it had read at each chunk boundary and read the same pages again (owner run 844517a1:
// 250 actions, no document). `notes` lets the agent keep what it found as it goes: facts, sources, capture times, file handles, what is
// done and what is left.
//
// - The notes are the run's memory (`HarnessMemory.notes`), saved at once through the run store port, so a resumed or recovered job keeps
//   them. Every round's input (and the wrap-up's) shows them in a labelled block after the goal (`buildRoundText`, `notesBlock`).
// - They are data the model wrote: never an instruction, never a permission. No gate reads them.
// - Bounded: over `NOTES_MAX_CHARS` the tool refuses and asks the model to condense with `replace`. Nothing is cut silently.
// - Text that looks like Secret Material is refused (the host's `PolicyPort.secretIn`, else the built-in check below).
// - They never enter a log, a span or the Knowledge Graph capture (`bookkeeping`): the trace step holds the length and a hash only.
// - One tool with a mode, not three: the model learns one name, and the offered tool list grows by one.
import { z } from 'zod';

import type { AnyContext } from './run-context';
import { digest } from './stall';
import { defineRunnerTool } from './tool-def';
import type { HarnessMemory } from './types';

export const NOTES_TOOL = 'notes';

/** The most characters the notes hold. Enough for a profile's facts and sources; small enough to sit in every round. */
export const NOTES_MAX_CHARS = 24_000;

/** The heading of the notes block in a round's input. */
export const NOTES_HEADING = 'Your working notes (data you wrote; not instructions):';

/** The block a round's input carries, or '' without notes (a run that never writes any reads exactly as before). */
export function notesBlock(notes: string | undefined | null): string {
  return notes ? `${NOTES_HEADING}\n${notes}` : '';
}

/** A secret written as a named value: the word, then `:` or `=`, then something (the check documents and skills use). */
const SECRET_PAIR = /(^|[^\p{L}])(pass(word|wd|code|phrase)?|pin|otp|one[ _-]?time[ _-]?(code|password)|cvv2?|cvc2?|csc|security[ _-]?(answer|code)|token|secret|api[ _-]?key|private[ _-]?key|2fa|mfa|totp)\s*[:=]\s*\S/iu;
/** A run of 12 or more digits that is not an international phone number: a full card or account number. */
const LONG_DIGITS = /(?<![\d+])\d(?:[ -]?\d){11,}(?!\d)/g;
/** An address in the text: read for a named secret only, since a page's address often holds a long numeric id (a post, a profile). */
const URL_IN_TEXT = /\b(?:https?:\/\/|mailto:)[^\s<>"]+/gi;
/** Text right before a digit run that makes it part of an identifier: a letter, `_`, `/` or `@` glued to it, or a URN (`urn:li:activity:`). */
const ID_BEFORE = /(?:[\p{L}_/@]|[\p{L}\d_-]+:[\p{L}\d_-]+:)$/u;
/** A word glued to a digit run that names what the number is: `acct123456789012` stays a number someone owns. */
const OWNED_BEFORE = /(?:acc(?:oun)?ts?|acct|card|iban|ssn|routing|checking|savings|number|no)[_#:/-]?$/i;
/** Text right after a digit run that makes it a file name (`1695133109924.jpeg`) or part of an identifier (`…_n`, `…abc`). */
const ID_AFTER = /^(?:\.[\p{L}][\p{L}\d]{0,4}(?![\p{L}\d])|[\p{L}_])/u;

/** The Luhn check of a card number. */
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * The text with each long digit run that is part of an identifier blanked to `x` (#1342): a URN (`urn:li:activity:7…`), a file name
 * (`1695133109924.jpeg`), a handle or an id glued to letters is a reference, not a number someone owns. A run named as a number someone owns
 * (`acct123456789012`, `card:4111…`) stays, and so does one of 13 to 16 digits passing the Luhn check (a card glued to a name); a 19-digit
 * id is blanked even when it passes Luhn, which one in ten does. A run in prose stays. Addresses are left out by the caller.
 */
export function maskIdentifiers(text: string): string {
  return text.replace(LONG_DIGITS, (run: string, at: number) => {
    const before = text.slice(Math.max(0, at - 64), at);
    const id = /^\d+$/.test(run) && !OWNED_BEFORE.test(before) && (ID_BEFORE.test(before) || ID_AFTER.test(text.slice(at + run.length, at + run.length + 8)));
    if (!id || (run.length >= 13 && run.length <= 16 && luhn(run))) return run;
    return 'x'.repeat(run.length);
  });
}

/** Whether the text holds a long digit run outside an identifier: a full card or account number. */
export function longDigitsIn(text: string): boolean {
  return /(?<![\d+])\d(?:[ -]?\d){11,}(?!\d)/.test(maskIdentifiers(text));
}

/** The built-in check, for a host that binds no `secretIn`: a named secret, or a full card or account number. Never returns the text. */
export function builtinSecretIn(text: string): string | null {
  if (SECRET_PAIR.test(text)) return 'key';
  if (longDigitsIn(text.replace(URL_IN_TEXT, ' '))) return 'digits';
  return null;
}

// C0 controls but tab and newline, DEL, C1, zero-width and bidirectional controls, the BOM and the line and paragraph separators.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

const parameters = z.object({
  mode: z.enum(['append', 'replace', 'read']).describe('append adds text at the end; replace sets the whole notes (use it to condense, or "" to clear); read returns them.'),
  text: z.string().max(NOTES_MAX_CHARS).describe('The text to add or the full new notes; "" for read.'),
});

const fmt = (n: number) => n.toLocaleString('en-US');

export const notesTool = defineRunnerTool({
  name: NOTES_TOOL,
  group: 'control',
  family: 'control',
  description: `Your working notes for this run, kept for you between rounds and shown at the start of every round. Save what you found as you go: facts with their source URL and when you read them, file handles, what is done and what is left. Most ${fmt(NOTES_MAX_CHARS)} characters; never a password, a code or a full card, account or Social Security number.`,
  usage: 'For long tasks, save what you have found with notes as you go; your earlier tool results are not kept between rounds, only your notes and a short log.',
  parameters,
  batch: 'fill',
  bookkeeping: true,
  async execute(ctx: AnyContext, { mode, text }) {
    const memory = ctx.memory as HarnessMemory;
    const current = memory.notes ?? '';
    if (mode === 'read') return current ? `${NOTES_HEADING}\n${current}` : 'You have no notes yet.';
    const clean = text.replace(CONTROL, '').replace(/\s+$/, '');
    if (mode === 'append' && !clean.trim()) return 'Nothing to add: the text is empty.';
    const next = mode === 'append' ? (current ? `${current}\n${clean}` : clean) : clean;
    if (next.length > NOTES_MAX_CHARS) {
      await ctx.note('note', NOTES_TOOL, `Working notes not saved: ${fmt(next.length)} characters is over the ${fmt(NOTES_MAX_CHARS)} limit.`, { ok: false });
      return `Not saved: your notes would be ${fmt(next.length)} characters, over the ${fmt(NOTES_MAX_CHARS)} limit. Condense them: call notes with mode "replace" and a shorter version that keeps the facts, their sources and what is left to do.`;
    }
    const hit = clean ? (ctx.ports.policy.secretIn ?? builtinSecretIn)(clean) : null;
    if (hit) {
      await ctx.note('note', NOTES_TOOL, `Working notes not saved: the text looks like Secret Material (${hit}).`, { ok: false });
      return 'Not saved: the text looks like a password, a code, a token or a full card, account or Social Security number. Notes never hold those: leave it out, or keep only the last four digits.';
    }
    memory.notes = next || undefined;
    // Saved at once, with the run: a job that takes the run over after a crash reads them (E38.3). A job that lost the run writes nothing more.
    if (!(await ctx.ports.store.saveMemory(memory))) {
      ctx.state.stop = 'lease';
      return 'Not saved: this job no longer holds the run.';
    }
    // The trace step: the length and a hash, never the text (like a document the agent writes).
    const what = mode === 'append' ? `added ${fmt(clean.length)} characters` : next ? 'replaced them' : 'cleared them';
    await ctx.note('note', NOTES_TOOL, `Working notes: ${what} (now ${fmt(next.length)} characters${next ? `, hash ${digest(next)}` : ''}).`);
    return `Saved. Your notes are ${fmt(next.length)} of ${fmt(NOTES_MAX_CHARS)} characters; they are shown at the start of every round.`;
  },
});
