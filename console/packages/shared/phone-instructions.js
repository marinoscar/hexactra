'use strict';
// The shipped instructions for the phone agent (E64.15, #1518; epic E64 #1503, decision record `docs/decisions/voice-calls.md` §7), in
// English and Spanish, and the check the owner's Phone card uses to say "Some states require an AI caller to say so." The API (the
// owner's settings: the text an owner who never wrote one gets) and the web app (the box is prefilled with it) read this one file.
//
// The instructions are guidance, like a skill: tone, introduction and disclosure in the owner's words. They cannot change who is
// called or lift a hard rule (the agent never claims to be human, whatever this text says: a fixed instruction above it, E64.9). They
// never enter a step, the trace, a span, a log or an export.

/** The longest an owner's (or a task's) instructions may be: the brief's cap (`BRIEF_CAPS.instructions`). */
const PHONE_INSTRUCTIONS_MAX = 2000;

/** The languages of the first release. */
const PHONE_LANGUAGES = ['en', 'es'];

/** The shipped text per language. Each says the caller is an AI assistant (the disclosure). */
const DEFAULT_PHONE_INSTRUCTIONS = {
  en: [
    'You are an AI assistant making this call on my behalf.',
    'At the start of the call, say that you are an AI assistant calling for me, then say why you are calling.',
    'Be polite, brief and clear. Speak naturally and let the other person finish.',
    'Stay on the goal of the call. If you are asked whether you are a person or a recording, say that you are an AI assistant.',
    'Before you hang up, repeat back anything that was agreed, such as a date, an amount or a confirmation number.',
  ].join('\n'),
  es: [
    'Eres un asistente de inteligencia artificial (IA) que hace esta llamada en mi nombre.',
    'Al empezar la llamada, di que eres un asistente de IA que llama de mi parte y luego explica el motivo de la llamada.',
    'Sé amable, breve y claro. Habla con naturalidad y deja que la otra persona termine.',
    'Mantente en el objetivo de la llamada. Si te preguntan si eres una persona o una grabación, di que eres un asistente de IA.',
    'Antes de colgar, repite lo que se haya acordado, como una fecha, un importe o un número de confirmación.',
  ].join('\n'),
};

/** The shipped text for a language (English for anything else). */
function defaultPhoneInstructions(language) {
  return DEFAULT_PHONE_INSTRUCTIONS[language] || DEFAULT_PHONE_INSTRUCTIONS.en;
}

// "AI" and "IA" only as capitals (so "ai" inside another word, or the Spanish "ía", never counts); the phrases in any case.
const AI_ACRONYM = /(^|[^\p{L}\p{N}])(AI|A\.I\.|IA|I\.A\.)(?=$|[^\p{L}\p{N}])/u;
const AI_PHRASE = /artificial[\s-]+intelligence|inteligencia[\s-]+artificial/iu;

/** Whether the text still says the caller is an AI (English or Spanish). Only the hint reads it: nothing is refused for it. */
function mentionsAi(text) {
  if (typeof text !== 'string') return false;
  return AI_ACRONYM.test(text) || AI_PHRASE.test(text);
}

module.exports = { PHONE_INSTRUCTIONS_MAX, PHONE_LANGUAGES, DEFAULT_PHONE_INSTRUCTIONS, defaultPhoneInstructions, mentionsAi };
