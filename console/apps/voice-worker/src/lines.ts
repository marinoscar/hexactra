// The fixed lines the worker says itself (E64.9, #1512): only when it must end a call the model did not end. E64.14 (#1517) owns the
// wording per language; keep the keys.
import type { VoiceLanguage } from './contract';

export type ClosingLine = 'call_limit' | 'hold_limit' | 'console_lost';

export const CLOSING_LINES: Readonly<Record<VoiceLanguage, Readonly<Record<ClosingLine, string>>>> = {
  en: {
    call_limit: 'I have to end this call now. Thank you for your time. Goodbye.',
    hold_limit: 'I have been on hold too long, so I will call back later. Goodbye.',
    console_lost: 'I am sorry, I have to end this call now. We will call back. Goodbye.',
  },
  es: {
    call_limit: 'Tengo que terminar esta llamada ahora. Gracias por su tiempo. Adiós.',
    hold_limit: 'He estado en espera demasiado tiempo, así que volveremos a llamar más tarde. Adiós.',
    console_lost: 'Lo siento, tengo que terminar esta llamada ahora. Volveremos a llamar. Adiós.',
  },
};

/** What the worker asks the model when it reached a voicemail and the brief says `leave_message`. */
export const VOICEMAIL_REPLY: Readonly<Record<VoiceLanguage, string>> = {
  en: 'You reached a voicemail. Leave one short message now, at most two sentences: who you are calling for and why. No facts, no saved value.',
  es: 'Llegaste a un buzón de voz. Deja ahora un mensaje breve, de dos frases como máximo: para quién llamas y por qué. Sin datos ni valores guardados.',
};
