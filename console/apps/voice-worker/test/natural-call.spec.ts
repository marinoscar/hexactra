// A call sounds natural (#1614): noise cancellation on the other party's leg, a VAD so they can cut the agent off, and a speaking
// style under the fixed rules in both languages.
import { inference } from '@livekit/agents';

import { startCallSchema, VOICE_LANGUAGES } from '../src/contract';
import { assembleInstructions, FIXED_RULES, OWNER_FENCE_OPEN } from '../src/instructions';
import { FIXED_LINES, OPENING_REPLY } from '../src/lines';
import { bargeInVad, sipLegOptions } from '../src/livekit/livekit-media';
import { request } from './support';

const brief = (over: Record<string, unknown> = {}) => startCallSchema.parse(request({ brief: over })).brief;

describe('the phone leg (#1614)', () => {
  it("the other party's leg is dialled with noise cancellation; the owner's leg of a Join is not", () => {
    expect(sipLegOptions('callee')).toEqual({ krispEnabled: true });
    expect(sipLegOptions('owner')).toEqual({});
  });

  it('the session gets an explicit VAD, the bundled one, so the other party can cut the agent off', () => {
    const vad = bargeInVad();
    expect(vad).toBeInstanceOf(inference.VAD);
    expect(vad.provider).toBe('livekit-local-inference');
  });
});

describe('how to speak (#1614)', () => {
  it.each(VOICE_LANGUAGES)('%s: the style block follows every fixed rule and comes before the goal and the owner\'s text', (language) => {
    const t = FIXED_RULES[language];
    const text = assembleInstructions(brief({ language }));
    const style = text.indexOf(t.styleHeader);
    expect(style).toBeGreaterThan(text.indexOf(t.rules[t.rules.length - 1]!));
    expect(style).toBeLessThan(text.indexOf(t.goal));
    expect(text.indexOf(t.goal)).toBeLessThan(text.indexOf(OWNER_FENCE_OPEN));
    for (const line of t.style) expect(text).toContain(`- ${line}`);
    expect(text.startsWith(t.header)).toBe(true);
  });

  it('both languages carry the same nine lines: pace, backchannels, interruptions, the opening, no volunteered AI, a repeated hello, patience, noise, menus', () => {
    expect(FIXED_RULES.en.style).toHaveLength(9);
    expect(FIXED_RULES.es.style).toHaveLength(9);
    expect(FIXED_RULES.en.style[1]).toMatch(/^Backchannel policy:/);
    expect(FIXED_RULES.en.style[2]).toMatch(/^Interruption policy:/);
    expect(FIXED_RULES.en.style[7]).toMatch(/cough, music/);
    expect(FIXED_RULES.es.style[7]).toMatch(/tos, música/);
  });

  it('the start of a call (#1628): one short introduction after the greeting, and a repeated hello means it was not heard', () => {
    expect(FIXED_RULES.en.style[3]).toMatch(/^Opening policy: Let the other person greet first\..*one short sentence: a greeting and who you are calling for\..*wait for their answer/);
    expect(FIXED_RULES.es.style[3]).toMatch(/^Política de apertura: deja que la otra persona salude primero\..*una sola frase corta: un saludo y de parte de quién llamas\..*espera su respuesta/);
    expect(FIXED_RULES.en.style[5]).toMatch(/"hello" again.*did not hear you.*introduction again, slowly/);
    expect(FIXED_RULES.es.style[5]).toMatch(/no te oyó: repite tu presentación, despacio/);
  });

  it('does not volunteer that it is an AI, unless the goal or the owner says so; asked, it still says yes (#1646)', () => {
    expect(FIXED_RULES.en.style[4]).toMatch(/^Do not bring up that you are an AI yourself.*unless your goal or the owner's instructions tell you to.*If anyone asks, fixed rule 1 applies/);
    expect(FIXED_RULES.es.style[4]).toMatch(/^No menciones por tu cuenta que eres una IA.*salvo que tu objetivo o las instrucciones del titular.*Si alguien pregunta, se aplica la regla fija 1/);
    for (const language of VOICE_LANGUAGES) {
      expect(FIXED_LINES[language].voicemail_frame).not.toMatch(/\bAI\b|\bIA\b|artificial/);
      expect(OPENING_REPLY[language]).not.toMatch(/\bAI\b|\bIA\b|artificial/);
    }
    expect(FIXED_RULES.en.rules[0]).toMatch(/say yes: you are an AI assistant.*Never claim or imply that you are a human/);
    expect(FIXED_RULES.es.rules[0]).toMatch(/di que sí: eres un asistente de IA/);
  });

  it('the style never says the agent is a person', () => {
    for (const language of VOICE_LANGUAGES) expect(FIXED_RULES[language].style.join(' ')).not.toMatch(/you are a (person|human)|eres una persona/i);
  });
});
