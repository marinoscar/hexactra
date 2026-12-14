// The test phone menu on the worker's media seam (E64.23, #1526): the same menu script (`menu-script.ts`) as the live Telnyx driver, played
// through the worker's `FakeMedia`, with a scripted stand-in for the voice model. CI's end-to-end (`apps/api/test/voice-e2e.db.spec.ts`)
// runs the real console runner, the real calls service, the real LiveKit call engine provider and the real voice worker over it; only the
// phone line and the voice model are this file. INVENTED data.
//
//   the line      the menu's prompts arrive as the other party's turns; the worker's keypad tones (`sendDtmf`, including a saved value
//                 the console released for `send_dtmf_secret`) arrive at the menu; the worker's hang-up is the menu's "caller hung up";
//                 a transfer rings the test owner, who answers;
//   the model     `FakeCaller` reacts to the menu's stage, never to its words: the choice key, the saved value by LABEL (it never holds
//                 a value), a question to the person, the answer `report`ed, the call ended or the owner asked for.
import type { CallEvent } from '../src/contract';
import { DialError, type DialRequest, type MediaAdapter, type MediaCall, type MediaEvents } from '../src/media';
import { FakeMedia, type FakeCall } from '../src/testing/fake-media';
import { TestMenu, type MenuAction, type MenuConfig, type MenuRecord } from './menu-script';

/** What the stand-in for the voice model does at each stage of the menu. */
export interface FakeCaller {
  /** The key pressed at the choice prompt. */
  choice: string;
  /** The label of the saved value entered at the account prompt (`send_dtmf_secret`); null: the account prompt is left unanswered. */
  secretLabel: string | null;
  /** What it asks the person. */
  question: string;
  /** After the person answered: report the value under this key and end the call (`report`), or ask for the owner (`transfer`). */
  then: 'report' | 'transfer';
  reportKey?: string;
}

export interface MenuMediaOptions {
  /** The menu each dial gets. */
  menu: () => Partial<MenuConfig>;
  caller: FakeCaller;
  /** After the owner answered a transfer, the person and the owner talk this long, then the menu hangs up. */
  ownerTalkMs?: number;
  /** Pause between two moves on the line (lets the worker's events flow in order). */
  stepMs?: number;
}

export interface MenuCall {
  menu: TestMenu;
  fake: FakeCall;
  /** Every tool answer the stand-in model read, in order (fixed texts of the worker). */
  toolAnswers: string[];
  /** The words of the menu and the person, as the worker heard them. */
  heard: string[];
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class MenuMedia implements MediaAdapter {
  readonly inner = new FakeMedia();
  readonly calls: MenuCall[] = [];

  constructor(private readonly opts: MenuMediaOptions) {}

  ready(): boolean {
    return this.inner.ready();
  }

  /** The last dial's menu record. */
  get record(): MenuRecord {
    const c = this.calls[this.calls.length - 1];
    if (!c) throw new Error('the menu was never called');
    return c.menu.record();
  }

  get dials(): number {
    return this.inner.dials;
  }

  /** Makes the next dial fail before or after it reached the network (`known: false`: the outcome is not known). */
  failNextDial(e: DialError): this {
    this.inner.failNextDial(e);
    return this;
  }

  /** The next dial is answered by nobody we control: its media drops (the worker cannot know the outcome). */
  dropNext(): this {
    this.inner.script([{ type: 'status', status: 'ringing', at: new Date().toISOString() } satisfies CallEvent], 'drop');
    this.dropping += 1;
    return this;
  }
  private dropping = 0;

  async dial(req: DialRequest, events: MediaEvents): Promise<MediaCall> {
    const media = await this.inner.dial(req, events);
    const fake = this.inner.lastCall;
    if (this.dropping > 0) {
      this.dropping -= 1;
      return media;
    }
    const menu = new TestMenu(this.opts.menu());
    const call: MenuCall = { menu, fake, toolAnswers: [], heard: [] };
    this.calls.push(call);
    const step = this.opts.stepMs ?? 2;
    const live = () => !fake.hungUp && menu.stage !== 'ended';
    const tool = async (name: string, args: unknown) => {
      if (!live()) return;
      call.toolAnswers.push(await fake.callTool(name, args));
    };

    // The model's moves, by stage (never by the words it heard).
    const react = async (stage: MenuAction & { kind: 'say' }) => {
      const c = this.opts.caller;
      if (stage.stage === 'choice') await tool('send_dtmf', { digits: c.choice });
      else if (stage.stage === 'account' && c.secretLabel) await tool('send_dtmf_secret', { label: c.secretLabel });
      else if (stage.stage === 'person') {
        await wait(step);
        if (!live()) return;
        events.turn('agent', c.question);
        await apply(menu.heard());
      } else if (stage.stage === 'answered') {
        if (c.then === 'transfer') await tool('transfer_to_owner', { reason: 'The representative needs the account holder to decide.' });
        else {
          await tool('report', { key: c.reportKey ?? 'answer', value: menu.config.answerValue });
          await tool('end_call', { outcome: 'completed' });
        }
      }
    };

    const apply = async (actions: MenuAction[]): Promise<void> => {
      for (const a of actions) {
        await wait(step);
        if (fake.hungUp) return;
        if (a.kind === 'say') {
          call.heard.push(a.text);
          events.turn('other', a.text);
          await react(a);
        } else if (a.kind === 'hold') {
          const until = Date.now() + a.ms;
          while (Date.now() < until && live()) await wait(Math.min(20, a.ms));
          if (live()) await apply(menu.holdEnded());
        } else if (a.kind === 'hangup') {
          events.closed('remote_hangup');
          return;
        }
      }
    };

    const wrapped: MediaCall = {
      ...media,
      // The worker's keypad tones (a saved value included) reach the menu.
      sendDtmf: async (digits) => {
        await media.sendDtmf(digits);
        void apply(menu.digits(digits));
      },
      transfer: async (number, timeoutMs) => {
        await media.transfer(number, timeoutMs);
        menu.ownerAnswered(number);
      },
      // The owner took the call: the person and the owner talk (nothing of it is the console's), then the menu hangs up.
      leave: async () => {
        await media.leave();
        void wait(this.opts.ownerTalkMs ?? 50).then(() => {
          if (fake.hungUp || menu.stage === 'ended') return;
          menu.hungUp('menu');
          events.closed('remote_hangup');
        });
      },
      hangUp: async () => {
        menu.hungUp('caller');
        await media.hangUp();
      },
    };

    // The line rings, the menu answers and speaks first.
    void (async () => {
      await wait(step);
      events.ringing();
      await wait(step);
      if (fake.hungUp) return;
      events.answered();
      await apply(menu.answer());
    })();
    return wrapped;
  }
}

export { DialError };
