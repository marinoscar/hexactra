// Every fixed line of a call, in English and Spanish, in this one file (E64.9, #1512; E64.14, #1517). The Spanish is Latin-American,
// addressed with "usted" to the other party; the instructions to the model address it with "tú".
//
//   FIXED_LINES      what the agent says in set situations: the answer to "are you a machine?", the transfer line, the call-back line,
//                    the recording announcement (E64.19 says it first when the brief records), the voicemail message frame. The
//                    instructions (`instructions.ts`) quote them to the model; the worker says the recording line itself.
//   CLOSING_LINES    what the worker says itself, only when it must end a call the model did not end (a limit, the console lost).
//   VOICEMAIL_REPLY  what the worker asks the model when it reached a voicemail and the brief says `leave_message`.
//
// A test fails when a key is missing in one language or a line is empty (`test/languages.spec.ts`). Keep the keys.
import type { VoiceLanguage } from './contract';

export type FixedLine = 'machine' | 'transfer' | 'call_back' | 'recording' | 'voicemail_frame';

/** `{reason}` in the voicemail frame is the model's own words: why it is calling, with no fact and no saved value. */
export const FIXED_LINES: Readonly<Record<VoiceLanguage, Readonly<Record<FixedLine, string>>>> = {
  en: {
    machine: 'Yes, I am an AI assistant calling on behalf of a customer.',
    transfer: 'One moment, please. I am connecting you with the person I am calling for.',
    call_back: 'I need to check on that first. We will call you back. Thank you.',
    recording: 'Please note that this call is being recorded.',
    voicemail_frame: 'Hello, this is an AI assistant calling on behalf of a customer about {reason}. We will call back. Thank you.',
  },
  es: {
    machine: 'Sí, soy un asistente de inteligencia artificial que llama de parte de un cliente.',
    transfer: 'Un momento, por favor. Le comunico con la persona de parte de quien llamo.',
    call_back: 'Primero tengo que confirmarlo. Le devolveremos la llamada. Gracias.',
    recording: 'Le informo que esta llamada se está grabando.',
    voicemail_frame: 'Hola, le habla un asistente de inteligencia artificial que llama de parte de un cliente por {reason}. Volveremos a llamar. Gracias.',
  },
};

export type ClosingLine = 'call_limit' | 'hold_limit' | 'console_lost';

export const CLOSING_LINES: Readonly<Record<VoiceLanguage, Readonly<Record<ClosingLine, string>>>> = {
  en: {
    call_limit: 'I have to end this call now. Thank you for your time. Goodbye.',
    hold_limit: 'I have been on hold too long, so we will call back later. Goodbye.',
    console_lost: 'I am sorry, I have to end this call now. We will call back. Goodbye.',
  },
  es: {
    call_limit: 'Tengo que terminar la llamada ahora. Muchas gracias por su tiempo. Hasta luego.',
    hold_limit: 'Llevo demasiado tiempo en espera, así que volveremos a llamar más tarde. Hasta luego.',
    console_lost: 'Disculpe, tengo que terminar la llamada ahora. Volveremos a llamar. Hasta luego.',
  },
};

/** What the worker asks the model when it reached a voicemail and the brief says `leave_message`: the frame, filled in. */
export const VOICEMAIL_REPLY: Readonly<Record<VoiceLanguage, string>> = {
  en: `You reached a voicemail. Leave one short message now, in this frame, with {reason} in a few words of your own: "${FIXED_LINES.en.voicemail_frame}" No facts, no saved value.`,
  es: `Llegaste a un buzón de voz. Deja ahora un mensaje breve con este formato, con {reason} en pocas palabras tuyas: "${FIXED_LINES.es.voicemail_frame}" Sin datos ni valores guardados.`,
};
