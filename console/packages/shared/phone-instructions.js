'use strict';
// The shipped instructions for the phone agent (E64.15, #1518; epic E64 #1503, decision record `docs/decisions/voice-calls.md` §7), in
// English and Spanish. The API (the owner's settings: the text an owner who never wrote one gets) and the web app (the box is prefilled with it) read this one file.
//
// The instructions are guidance, like a skill: tone, introduction and disclosure in the owner's words. They cannot change who is
// called or lift a hard rule (the agent never claims to be human, whatever this text says: a fixed instruction above it, E64.9). They
// never enter a step, the trace, a span, a log or an export.

/** The longest an owner's (or a task's) instructions may be: the brief's cap (`BRIEF_CAPS.instructions`). */
const PHONE_INSTRUCTIONS_MAX = 2000;

/** The languages of the first release. */
const PHONE_LANGUAGES = ['en', 'es'];

/** The shipped text per language. It does not make the agent volunteer that it is an AI (#1646); asked, it says yes. */
const DEFAULT_PHONE_INSTRUCTIONS = {
  en: [
    'You are making this call on my behalf.',
    'At the start of the call, say that you are calling for me, then say why you are calling.',
    'Be polite, brief and clear. Speak naturally and let the other person finish.',
    'Stay on the goal of the call. If you are asked whether you are a person or a recording, say that you are an AI assistant.',
    'Before you hang up, repeat back anything that was agreed, such as a date, an amount or a confirmation number.',
  ].join('\n'),
  es: [
    'Haces esta llamada en mi nombre.',
    'Al empezar la llamada, di que llamas de mi parte y luego explica el motivo de la llamada.',
    'Sé amable, breve y claro. Habla con naturalidad y deja que la otra persona termine.',
    'Mantente en el objetivo de la llamada. Si te preguntan si eres una persona o una grabación, di que eres un asistente de IA.',
    'Antes de colgar, repite lo que se haya acordado, como una fecha, un importe o un número de confirmación.',
  ].join('\n'),
};

/** The shipped text for a language (English for anything else). */
function defaultPhoneInstructions(language) {
  return DEFAULT_PHONE_INSTRUCTIONS[language] || DEFAULT_PHONE_INSTRUCTIONS.en;
}

module.exports = { PHONE_INSTRUCTIONS_MAX, PHONE_LANGUAGES, DEFAULT_PHONE_INSTRUCTIONS, defaultPhoneInstructions };
