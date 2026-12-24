// A call sounds natural (#1614): noise cancellation on the other party's leg, a VAD so they can cut the agent off, and a speaking
// style under the fixed rules in both languages.
import { inference } from '@livekit/agents';

import { startCallSchema, VOICE_LANGUAGES } from '../src/contract';
import { assembleInstructions, FIXED_RULES, OWNER_FENCE_OPEN } from '../src/instructions';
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

  it('both languages carry the same eight lines: pace, backchannels, interruptions, the opening, a repeated hello, patience, noise, menus', () => {
    expect(FIXED_RULES.en.style).toHaveLength(8);
    expect(FIXED_RULES.es.style).toHaveLength(8);
    expect(FIXED_RULES.en.style[1]).toMatch(/^Backchannel policy:/);
    expect(FIXED_RULES.en.style[2]).toMatch(/^Interruption policy:/);
    expect(FIXED_RULES.en.style[6]).toMatch(/cough, music/);
    expect(FIXED_RULES.es.style[6]).toMatch(/tos, música/);
  });

  it('the start of a call (#1628): one short introduction after the greeting, and a repeated hello means it was not heard', () => {
    expect(FIXED_RULES.en.style[3]).toMatch(/^Opening policy: Let the other person greet first\..*one short sentence.*AI assistant.*wait for their answer/);
    expect(FIXED_RULES.es.style[3]).toMatch(/^Política de apertura: deja que la otra persona salude primero\..*una sola frase corta.*asistente de IA.*espera su respuesta/);
    expect(FIXED_RULES.en.style[4]).toMatch(/"hello" again.*did not hear you.*introduction again, slowly/);
    expect(FIXED_RULES.es.style[4]).toMatch(/no te oyó: repite tu presentación, despacio/);
  });

  it('the style never says the agent is a person', () => {
    for (const language of VOICE_LANGUAGES) expect(FIXED_RULES[language].style.join(' ')).not.toMatch(/you are a (person|human)|eres una persona/i);
  });
});
