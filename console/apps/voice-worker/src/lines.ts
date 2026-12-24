// Every fixed line of a call, in English and Spanish, in this one file (E64.9, #1512; E64.14, #1517). The Spanish is Latin-American,
// addressed with "usted" to the other party; the instructions to the model address it with "tú".
//
//   FIXED_LINES      what the agent says in set situations: the answer to "are you a machine?", the transfer line (the worker says it
//                    itself when a transfer starts, naming the owner's first name when the brief has it, E64.12), the call-back line,
//                    the voicemail message frame. The instructions (`instructions.ts`) quote them to the model.
//   CLOSING_LINES    what the worker says itself, only when it must end a call the model did not end (a limit, the console lost).
//   VOICEMAIL_REPLY  what the worker asks the model when it reached a voicemail and the brief says `leave_message`.
//   OPENING_REPLY    what the worker asks the model when the call was answered and nobody spoke (#1628).
//
// A test fails when a key is missing in one language or a line is empty (`test/languages.spec.ts`). Keep the keys.
import type { VoiceLanguage } from './contract';

export type FixedLine = 'machine' | 'transfer' | 'transfer_named' | 'call_back' | 'voicemail_frame';

/** `{reason}` in the voicemail frame is the model's own words: why it is calling, with no fact and no saved value. */
export const FIXED_LINES: Readonly<Record<VoiceLanguage, Readonly<Record<FixedLine, string>>>> = {
  en: {
    machine: 'Yes, I am an AI assistant calling on behalf of a customer.',
    transfer: 'One moment, please. I am connecting you with the person I am calling for.',
    transfer_named: 'One moment, please. I am connecting you with {name}.',
    call_back: 'I need to check on that first. We will call you back. Thank you.',
    voicemail_frame: 'Hello, this is an AI assistant calling on behalf of a customer about {reason}. We will call back. Thank you.',
  },
  es: {
    machine: 'Sí, soy un asistente de inteligencia artificial que llama de parte de un cliente.',
    transfer: 'Un momento, por favor. Le comunico con la persona de parte de quien llamo.',
    transfer_named: 'Un momento, por favor. Le comunico con {name}.',
    call_back: 'Primero tengo que confirmarlo. Le devolveremos la llamada. Gracias.',
    voicemail_frame: 'Hola, le habla un asistente de inteligencia artificial que llama de parte de un cliente por {reason}. Volveremos a llamar. Gracias.',
  },
};

/** `owner_no_answer` (E64.12): the owner did not answer the transfer; the agent says they will call back and ends the call. */
export type ClosingLine = 'call_limit' | 'hold_limit' | 'console_lost' | 'owner_no_answer';

export const CLOSING_LINES: Readonly<Record<VoiceLanguage, Readonly<Record<ClosingLine, string>>>> = {
  en: {
    call_limit: 'I have to end this call now. Thank you for your time. Goodbye.',
    hold_limit: 'I have been on hold too long, so we will call back later. Goodbye.',
    console_lost: 'I am sorry, I have to end this call now. We will call back. Goodbye.',
    owner_no_answer: 'I am sorry, they cannot come to the phone right now. They will call you back. Thank you. Goodbye.',
  },
  es: {
    call_limit: 'Tengo que terminar la llamada ahora. Muchas gracias por su tiempo. Hasta luego.',
    hold_limit: 'Llevo demasiado tiempo en espera, así que volveremos a llamar más tarde. Hasta luego.',
    console_lost: 'Disculpe, tengo que terminar la llamada ahora. Volveremos a llamar. Hasta luego.',
    owner_no_answer: 'Disculpe, en este momento no puede atender. Le devolverá la llamada. Gracias. Hasta luego.',
  },
};

/** The transfer line the worker says, in the call's language: with the owner's first name when the brief has one. */
export function transferLine(language: VoiceLanguage, ownerName: string | null): string {
  return ownerName ? FIXED_LINES[language].transfer_named.replace('{name}', ownerName) : FIXED_LINES[language].transfer;
}

/** What the worker asks the model when it reached a voicemail and the brief says `leave_message`: the frame, filled in. */
export const VOICEMAIL_REPLY: Readonly<Record<VoiceLanguage, string>> = {
  en: `You reached a voicemail. Leave one short message now, in this frame, with {reason} in a few words of your own: "${FIXED_LINES.en.voicemail_frame}" No facts, no saved value.`,
  es: `Llegaste a un buzón de voz. Deja ahora un mensaje breve con este formato, con {reason} en pocas palabras tuyas: "${FIXED_LINES.es.voicemail_frame}" Sin datos ni valores guardados.`,
};

/** What the worker asks the model when the call was answered and nobody spoke (#1628): its introduction, once. */
export const OPENING_REPLY: Readonly<Record<VoiceLanguage, string>> = {
  en: 'The call was answered and nobody has spoken yet. Say hello and your one-sentence introduction now, then wait for an answer.',
  es: 'Contestaron la llamada y nadie ha hablado todavía. Saluda y di ahora tu presentación de una sola frase, luego espera la respuesta.',
};
