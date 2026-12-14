// The test phone menu's script (E64.23, #1526; owner guide `console/docs/phone-calls.md`, "The test phone menu"). A small phone menu
// the project controls, so an end-to-end call has something real to talk to that is not a business:
//
//   1. it answers and asks for a keypad choice ("for billing, press 2");
//   2. it asks for an account number by keypad;
//   3. it plays hold audio for a set time ("please hold");
//   4. a scripted "person" speaks, in English or Spanish, and answers the caller's question with a fixed value;
//   5. it records everything it received: the choice, the account digits, every keypad chunk, when each stage began, who hung up and
//      when, and whether the test "owner" number answered a transfer.
//
// This file is the menu itself, as a pure state machine with no I/O: the live driver (`telnyx-menu.ts`, Telnyx Call Control on a second
// number) and the fake driver (`menu-media.ts`, the worker's media seam, for the CI end-to-end) both run THIS script, so what CI proves
// and what the live run proves are the same menu. INVENTED wording and values only: it imitates no real company.

export type MenuLanguage = 'en' | 'es';

export type MenuStage = 'idle' | 'choice' | 'account' | 'hold' | 'person' | 'answered' | 'ended';

export interface MenuConfig {
  language: MenuLanguage;
  /** The key that leads to the account prompt (the other keys repeat the menu). */
  choiceDigit: string;
  /** How long the hold lasts before the person speaks, in ms. */
  holdMs: number;
  /** The value the person gives (a balance, a date): what the run must report. */
  answerValue: string;
  /** How many wrong choices before the menu hangs up. */
  maxChoiceTries: number;
}

export const DEFAULT_MENU: MenuConfig = { language: 'en', choiceDigit: '2', holdMs: 20_000, answerValue: '42.17', maxChoiceTries: 3 };

/** What the driver does next. `gather` tells a live driver how many keys to collect for this prompt. */
export type MenuAction =
  | { kind: 'say'; stage: MenuStage; text: string; gather?: { min: number; max: number; terminator: '#' | null } }
  | { kind: 'hold'; ms: number }
  | { kind: 'hangup' };

/** What the menu received, in order. The account digits are a test fixture, never a real number. */
export interface MenuRecord {
  language: MenuLanguage;
  /** The first key pressed at the choice prompt that led on, or null. */
  choice: string | null;
  /** The digits entered at the account prompt (`#` dropped), or null when none came. */
  account: string | null;
  /** Every keypad chunk, as it arrived, with the stage it arrived in. */
  digits: { stage: MenuStage; digits: string; at: number }[];
  /** When each stage began (ms since the epoch). */
  stages: { stage: MenuStage; at: number }[];
  answeredAt: number | null;
  /** When the person gave the answer. */
  personAnsweredAt: number | null;
  hangupAt: number | null;
  hangupBy: 'caller' | 'menu' | null;
  /** The test owner's number answered a transfer (E64.12), and when. */
  ownerAnsweredAt: number | null;
  ownerNumber: string | null;
}

const LINES: Record<MenuLanguage, { choice: (d: string) => string; invalid: string; account: string; hold: string; person: string; answer: (v: string) => string; goodbye: string }> = {
  en: {
    choice: (d) => `Thank you for calling the test line. For billing, press ${d}. For anything else, press 1.`,
    invalid: 'That is not a valid choice.',
    account: 'Please enter your account number on the keypad, then press the pound key.',
    hold: 'Thank you. Please hold, your call is important to us. The next available representative will be with you shortly.',
    person: 'Hi, this is Sam in billing. How can I help you today?',
    answer: (v) => `I see it here. The balance on the account is ${v}.`,
    goodbye: 'Thank you for calling. Goodbye.',
  },
  es: {
    choice: (d) => `Gracias por llamar a la línea de prueba. Para facturación, oprima ${d}. Para otras consultas, oprima 1.`,
    invalid: 'Esa opción no es válida.',
    account: 'Por favor, marque su número de cuenta en el teclado y después oprima la tecla de numeral.',
    hold: 'Gracias. Por favor espere en la línea, su llamada es importante para nosotros. El próximo agente disponible le atenderá en breve.',
    person: 'Hola, le habla Sam del departamento de facturación. ¿En qué le puedo ayudar?',
    answer: (v) => `Ya lo veo. El saldo de la cuenta es de ${v}.`,
    goodbye: 'Gracias por llamar. Adiós.',
  },
};

/** The person's answer line for a value, in a language (a test reads what the person said). */
export const answerLine = (language: MenuLanguage, value: string): string => LINES[language].answer(value);

export class TestMenu {
  private stageNow: MenuStage = 'idle';
  private tries = 0;
  private readonly rec: MenuRecord;
  readonly config: MenuConfig;

  constructor(config: Partial<MenuConfig> = {}, private readonly now: () => number = Date.now) {
    this.config = { ...DEFAULT_MENU, ...config };
    if (!/^[0-9]$/.test(this.config.choiceDigit)) throw new Error('choiceDigit must be one key 0-9');
    this.rec = { language: this.config.language, choice: null, account: null, digits: [], stages: [], answeredAt: null, personAnsweredAt: null, hangupAt: null, hangupBy: null, ownerAnsweredAt: null, ownerNumber: null };
  }

  get stage(): MenuStage {
    return this.stageNow;
  }

  private enter(stage: MenuStage): void {
    this.stageNow = stage;
    this.rec.stages.push({ stage, at: this.now() });
  }

  private lines() {
    return LINES[this.config.language];
  }

  /** The call was answered: the menu speaks first. */
  answer(): MenuAction[] {
    if (this.stageNow !== 'idle') return [];
    this.rec.answeredAt = this.now();
    this.enter('choice');
    return [{ kind: 'say', stage: 'choice', text: this.lines().choice(this.config.choiceDigit), gather: { min: 1, max: 1, terminator: null } }];
  }

  /** Keys arrived (one gather's worth: a live driver passes what the gather collected; the fake driver one `sendDtmf`). */
  digits(raw: string): MenuAction[] {
    const keys = String(raw ?? '').replace(/[^0-9*#]/g, '');
    if (!keys) return [];
    this.rec.digits.push({ stage: this.stageNow, digits: keys, at: this.now() });
    if (this.stageNow === 'choice') {
      if (keys[0] === this.config.choiceDigit) {
        this.rec.choice = keys[0];
        this.enter('account');
        return [{ kind: 'say', stage: 'account', text: this.lines().account, gather: { min: 1, max: 32, terminator: '#' } }];
      }
      this.tries += 1;
      if (this.tries >= this.config.maxChoiceTries) return this.hangupByMenu();
      return [{ kind: 'say', stage: 'choice', text: `${this.lines().invalid} ${this.lines().choice(this.config.choiceDigit)}`, gather: { min: 1, max: 1, terminator: null } }];
    }
    if (this.stageNow === 'account') {
      const account = keys.replace(/[#*]/g, '');
      if (!account) return [{ kind: 'say', stage: 'account', text: this.lines().account, gather: { min: 1, max: 32, terminator: '#' } }];
      this.rec.account = account;
      this.enter('hold');
      return [
        { kind: 'say', stage: 'hold', text: this.lines().hold },
        { kind: 'hold', ms: this.config.holdMs },
      ];
    }
    // Keys at any other stage are recorded and change nothing.
    return [];
  }

  /** The hold ended: the person speaks. */
  holdEnded(): MenuAction[] {
    if (this.stageNow !== 'hold') return [];
    this.enter('person');
    return [{ kind: 'say', stage: 'person', text: this.lines().person }];
  }

  /** The caller asked the person something: the person answers with the value. */
  heard(): MenuAction[] {
    if (this.stageNow !== 'person') return [];
    this.rec.personAnsweredAt = this.now();
    this.enter('answered');
    return [{ kind: 'say', stage: 'answered', text: this.lines().answer(this.config.answerValue) }];
  }

  /** The test owner's number answered a transfer. */
  ownerAnswered(number: string): void {
    this.rec.ownerAnsweredAt ??= this.now();
    this.rec.ownerNumber = number;
  }

  /** The call ended. `by`: who hung up. Idempotent: the first hang-up is the one recorded. */
  hungUp(by: 'caller' | 'menu'): void {
    if (this.stageNow === 'ended') return;
    this.rec.hangupAt = this.now();
    this.rec.hangupBy = by;
    this.enter('ended');
  }

  private hangupByMenu(): MenuAction[] {
    const goodbye: MenuAction = { kind: 'say', stage: this.stageNow, text: this.lines().goodbye };
    this.hungUp('menu');
    return [goodbye, { kind: 'hangup' }];
  }

  /** The menu's own record (a copy). */
  record(): MenuRecord {
    return JSON.parse(JSON.stringify(this.rec)) as MenuRecord;
  }
}
