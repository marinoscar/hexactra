// Hold, voicemail and phone-menu detection from what the other party said (E64.9, #1512; E64.14, #1517), and the language they speak.
// The media adapter may also signal hold, voicemail or a menu directly (LiveKit's answering-machine detection, a hold detector of its
// own); these phrase lists are the worker's fallback, in English and Spanish, and what the tests drive. A phrase list decides a status,
// and `spokenLanguage` the language of the worker's own closing lines, only: neither changes a limit, a number or what may be agreed.

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const HOLD = [
  'please hold',
  'please stay on the line',
  'your call is important',
  'all of our representatives are',
  'all our agents are',
  'next available',
  'you are caller number',
  'estimated wait time',
  'por favor espere',
  'espere en la linea',
  'favor de esperar',
  'no cuelgue',
  'por favor permanezca en la linea',
  'su llamada es importante',
  'todos nuestros agentes',
  'todos nuestros representantes',
  'el proximo agente disponible',
  'tiempo de espera',
].map(norm);

const VOICEMAIL = [
  'leave a message',
  'leave your message',
  'after the tone',
  'after the beep',
  'is not available',
  'mailbox is full',
  'deje su mensaje',
  'deje su recado',
  'grabe su mensaje',
  'al escuchar el tono',
  'deje un mensaje',
  'despues del tono',
  'no esta disponible',
  'buzon de voz',
].map(norm);

/** The recording announcement as the agent may word it (#1624). */
const RECORDING = ['call is being recorded', 'llamada se esta grabando', 'llamada esta siendo grabada'].map(norm);

export const saysRecorded = (text: string): boolean => {
  const t = ` ${norm(text)} `;
  return RECORDING.some((p) => t.includes(` ${p} `));
};

/** A closing line (#1610): the agent's own goodbye, after which the worker hangs up if nobody speaks. */
const GOODBYE = [
  'goodbye',
  'good bye',
  'bye',
  'have a good day',
  'have a great day',
  'have a nice day',
  'have a good one',
  'have a good night',
  'that s all i needed',
  'that is all i needed',
  'that s all i need',
  'that s everything',
  'adios',
  'hasta luego',
  'que tenga buen dia',
  'que tenga un buen dia',
  'que tenga buena tarde',
  'que tenga buenas noches',
  'eso es todo',
  'es todo lo que necesitaba',
].map(norm);

export function soundsLikeGoodbye(text: string): boolean {
  const t = ` ${norm(text)} `;
  return GOODBYE.some((p) => t.includes(` ${p} `));
}

export function soundsLikeHold(text: string): boolean {
  const t = norm(text);
  return HOLD.some((p) => t.includes(p));
}

export function soundsLikeVoicemail(text: string): boolean {
  const t = norm(text);
  return VOICEMAIL.some((p) => t.includes(p));
}

const KEY = '(\\d|one|two|three|four|five|six|seven|eight|nine|zero|star|pound|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|cero|asterisco|numeral|gato)';
/** "Press 1", "press the star key", "oprima 2", "marque el número 3", "presione la tecla 9", "pulse 1", "digite 0". */
const MENU = new RegExp(`\\b(press|dial|oprima|presione|marque|pulse|digite)( the| el| la| numero| el numero| la tecla)? ${KEY}\\b`);

/** A phone menu offering keys, in English or Spanish ("For English, press 1", "Para español, oprima 2"). */
export function soundsLikeMenu(text: string): boolean {
  return MENU.test(norm(text));
}

/** Short, frequent words of each language that the other does not share. */
const LANGUAGE_WORDS = {
  en: new Set('the and to of is are my your you for with on at this that it be please can could would will what how when hello hi yes thank thanks speak english have been we i call back later sorry goodbye'.split(' ')),
  es: new Set('el la los las de del que y en un una por para es son mi su al lo le como pero esta estan hay usted gracias hola bueno buenas dias tardes noches puedo ayudar habla espanol favor senor senora ahora llamada llamar tengo hasta luego'.split(' ')),
} as const;

/** The fewest counted words for a turn to say which language is spoken. */
export const SPOKEN_LANGUAGE_MIN_WORDS = 3;

/**
 * The language a turn of the other party is clearly in, or null (too short or mixed). Deterministic: a count of common words, each
 * language needing at least three and twice the other's. A phone menu is not counted (a Spanish option in an English menu is no switch).
 */
export function spokenLanguage(text: string): 'en' | 'es' | null {
  if (soundsLikeMenu(text)) return null;
  let en = 0;
  let es = (text.toLowerCase().match(/[ñ¿¡áéíóú]/gu) ?? []).length;
  for (const w of norm(text).split(' ')) {
    if (LANGUAGE_WORDS.en.has(w)) en += 1;
    if (LANGUAGE_WORDS.es.has(w)) es += 1;
  }
  if (en >= SPOKEN_LANGUAGE_MIN_WORDS && en >= 2 * es) return 'en';
  if (es >= SPOKEN_LANGUAGE_MIN_WORDS && es >= 2 * en) return 'es';
  return null;
}
