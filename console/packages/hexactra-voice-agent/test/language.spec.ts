// The language of a call (E64.14, #1517): the argument, else the owner's goal when it is clearly English or Spanish, else the default.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';
import { chooseCallLanguage, clearLanguageOf } from '../src/language';
import { fakeVoiceRun } from '../src/testing';
import { phoneCall } from '../src/tools/phone-call';

const EN_GOAL = 'Call the pharmacy and ask whether my prescription is ready for pickup today.';
const ES_GOAL = 'Llama a la farmacia y pregunta si mi receta está lista para recoger hoy.';
const MIXED = 'Llama a the pharmacy';

type Run = ReturnType<typeof fakeVoiceRun>;
const call = (run: Run, language: 'en' | 'es' | null) =>
  executeTool(run.ctx, phoneCall as never, { to: '(555) 010-0199', goal: 'Ask whether the prescription is ready.', facts: null, language }, new GatePipeline(run.gates as never) as never);

describe('clearLanguageOf: a deterministic check of the owner\'s text', () => {
  it.each([
    [EN_GOAL, 'en'],
    [ES_GOAL, 'es'],
    ['Pide una cita con el dentista para el martes por la mañana.', 'es'],
    ['Book a table for two at the restaurant on Friday evening.', 'en'],
    ['¿Puedes llamar al banco y preguntar por mi tarjeta?', 'es'],
    ['Llamar al doctor', null],
    ['Do the thing', null],
    [MIXED, null],
    ['', null],
    ['+1 555 010 0199', null],
  ])('%j -> %s', (text, expected) => {
    expect(clearLanguageOf(text)).toBe(expected);
  });

  it('a goal half in each language is no answer', () => {
    expect(clearLanguageOf('Call the bank and ask for my balance. Llama al banco y pregunta por mi saldo.')).toBeNull();
  });
});

describe('chooseCallLanguage: the order', () => {
  it('the argument first, whatever the goal and the default', () => {
    expect(chooseCallLanguage('en', ES_GOAL, 'es')).toBe('en');
    expect(chooseCallLanguage('es', EN_GOAL, 'en')).toBe('es');
  });

  it('then the goal when it is clearly English or Spanish', () => {
    expect(chooseCallLanguage(null, ES_GOAL, 'en')).toBe('es');
    expect(chooseCallLanguage(null, EN_GOAL, 'es')).toBe('en');
  });

  it('then the owner\'s default', () => {
    expect(chooseCallLanguage(null, MIXED, 'es')).toBe('es');
    expect(chooseCallLanguage(null, null, 'en')).toBe('en');
    expect(chooseCallLanguage(undefined, 'Do the thing', 'es')).toBe('es');
  });
});

describe('phone_call: the brief\'s language', () => {
  it('a Spanish goal gives a Spanish call for an owner whose default is English', async () => {
    const run = fakeVoiceRun({ goal: ES_GOAL });
    await call(run, null);
    expect(run.port.calls[0]!.language).toBe('es');
  });

  it('an English goal gives an English call for an owner whose default is Spanish', async () => {
    const run = fakeVoiceRun({ goal: EN_GOAL, defaults: { language: 'es' } });
    await call(run, null);
    expect(run.port.calls[0]!.language).toBe('en');
  });

  it('the argument wins over the goal', async () => {
    const run = fakeVoiceRun({ goal: ES_GOAL });
    await call(run, 'en');
    expect(run.port.calls[0]!.language).toBe('en');
  });

  it('an unclear goal leaves the owner\'s default', async () => {
    const run = fakeVoiceRun({ goal: MIXED, defaults: { language: 'es' } });
    await call(run, null);
    expect(run.port.calls[0]!.language).toBe('es');
  });

  it('the language is what the step records', async () => {
    const run = fakeVoiceRun({ goal: ES_GOAL });
    await call(run, null);
    const step = [...run.store.steps.values()].find((s) => (s as { action?: string }).action === 'phone_call') as { args?: Record<string, unknown> } | undefined;
    expect(step?.args?.language).toBe('es');
  });

  it('the instructions follow the call\'s language when the host gives them per language', async () => {
    const instructionsByLanguage = { en: 'Shipped English text. You are an AI assistant.', es: 'Texto en español. Eres un asistente de IA.' };
    const es = fakeVoiceRun({ goal: ES_GOAL, instructions: instructionsByLanguage.en, instructionsByLanguage });
    await call(es, null);
    expect(es.port.calls[0]!.instructions).toBe(instructionsByLanguage.es);
    const en = fakeVoiceRun({ goal: EN_GOAL, instructions: instructionsByLanguage.en, instructionsByLanguage });
    await call(en, null);
    expect(en.port.calls[0]!.instructions).toBe(instructionsByLanguage.en);
    const plain = fakeVoiceRun({ goal: ES_GOAL, instructions: 'One text for every call.' });
    await call(plain, null);
    expect(plain.port.calls[0]!.instructions).toBe('One text for every call.');
  });
});
