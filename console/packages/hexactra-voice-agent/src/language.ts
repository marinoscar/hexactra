// The language of a call (E64.14, #1517; epic E64 #1503). In order:
//
//   1. the `language` argument of `phone_call` (the model chose it);
//   2. else the language the owner's goal is clearly written in (the run's goal, which is the task's goal for a task run): a small,
//      deterministic word count over the owner's text, never a model, and never the text the model wrote for the call;
//   3. else the owner's default (`voice.language`, default `en`).
//
// "Clearly" means enough common words of one language and at least twice as many as of the other; anything less is no answer, and the
// default decides. Only English and Spanish are supported. A language decides how the call is spoken: it never changes who is called, a
// limit, a fact or what may be agreed.
import type { CallLanguage } from './brief';

/** Short, frequent words of each language that the other does not share (so "a", "no", "me" and "con" are not counted). */
const WORDS: Readonly<Record<CallLanguage, ReadonlySet<string>>> = {
  en: new Set(
    'the and to of is are my your for with on at this that it be please call ask about from have has will would can could when what whether if their they them our we an or not before after today tomorrow'.split(' '),
  ),
  es: new Set(
    'el la los las de del que y en un una unos unas por para es son mi mis su sus al lo le les como pero mas esta estan hay llama llamar llamada pregunta preguntar pide pedir si cuando hoy manana antes despues favor quiero necesito nuestra nuestro tengo tiene'.split(
      ' ',
    ),
  ),
};

/** Letters only Spanish uses: each counts as one Spanish word. */
const SPANISH_MARKS = /[ñ¿¡áéíóú]/gu;

/** The fewest counted words for an answer, and how many times the other language's count the winner needs. */
export const GOAL_LANGUAGE_MIN_WORDS = 3;
export const GOAL_LANGUAGE_RATIO = 2;

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z]+/)
    .filter(Boolean);

/** The language a text is clearly written in, or null (too short, mixed or neither). Deterministic. */
export function clearLanguageOf(text: string | null | undefined): CallLanguage | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  let en = 0;
  let es = (text.toLowerCase().match(SPANISH_MARKS) ?? []).length;
  for (const w of words(text)) {
    if (WORDS.en.has(w)) en += 1;
    if (WORDS.es.has(w)) es += 1;
  }
  if (en >= GOAL_LANGUAGE_MIN_WORDS && en >= GOAL_LANGUAGE_RATIO * es) return 'en';
  if (es >= GOAL_LANGUAGE_MIN_WORDS && es >= GOAL_LANGUAGE_RATIO * en) return 'es';
  return null;
}

/** The language of one call: the argument, else the owner's goal when it is clearly English or Spanish, else the owner's default. */
export function chooseCallLanguage(requested: CallLanguage | null | undefined, ownerGoal: string | null | undefined, ownerDefault: CallLanguage): CallLanguage {
  return requested ?? clearLanguageOf(ownerGoal) ?? ownerDefault;
}
