// Hold and voicemail detection from what the other party said (E64.9, #1512). The media adapter may also signal either directly
// (LiveKit's answering-machine detection, a hold detector of its own); these phrase lists are the worker's fallback, in English and
// Spanish, and what the tests drive. A phrase list decides a status only: it never changes a limit, a number or what may be agreed.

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
  'deje un mensaje',
  'despues del tono',
  'no esta disponible',
  'buzon de voz',
].map(norm);

export function soundsLikeHold(text: string): boolean {
  const t = norm(text);
  return HOLD.some((p) => t.includes(p));
}

export function soundsLikeVoicemail(text: string): boolean {
  const t = norm(text);
  return VOICEMAIL.some((p) => t.includes(p));
}
