// QuestionPort over the fabric's handoffs and the question broker: a question is a handoff in the browser host, mirrored into the inbox.
import { withAppOrigin } from '../../connected-apps/app-origin';
import { registrableDomain } from '../../approvals/approval-match';
import { questionSpecSchema, type QuestionHint, type QuestionSpec as BrokerSpec } from '../../questions/questions.contract';
import type { FabricSession } from '../fabric-session';
import type { QuestionPort, QuestionSpec } from '@marinoscar/hexactra-agent';
import { QUESTION_TIMEOUT } from '../../questions/questions.contract';
import type { HostDeps } from './deps';
import { mirror } from './finish-run';
import type { RunMemory } from './run-memory';
import type { QuestionSignIn } from '../../questions/questions.contract';
import type { LookedUpLogin } from '../saved-logins';
import { nearMatchOf, reasonOfLookup, reasonOfRegistration, saveUnavailableOf, SIGN_IN_REASONS, whyFix, whyText, type SaveUnavailableCode, type SignInReasonCode } from '../sign-in-reason';

export interface QuestionContext {
  d: HostDeps;
  userId: string;
  runId: string;
  /** The run row: an AI app that started it is named on a confirmation (#465). */
  run: { origin?: string | null; clientName?: string | null };
  session: FabricSession;
  sessionId: () => string;
  memory: RunMemory;
  /** Opens the run's browser when a question needs one and there is none yet (E39.7). */
  ensureSession?: () => Promise<void>;
  /**
   * The owner's provider can save a typed sign-in (E37.4b, E37.16): the browser host keeps the typed password for a few minutes, and the
   * card offers "Save this sign-in" for the page the browser is on.
   */
  saveLoginOn: boolean;
  /** The address of the browser's active tab, as the browser reports it (never the model's words); null when it cannot be read. */
  currentUrl?: () => Promise<string | null>;
  /**
   * E58.9: the run's task, when it has "Use my saved logins" off (null otherwise), and its goal. A login handoff, or any handoff of a goal that
   * says "saved login", then carries a hint to that setting when the owner keeps saved logins.
   */
  savedLoginsOff?: { taskId: string; goal: string } | null;
  /**
   * E58.15: the provider's registration at this job's start (`registered`, `not_enabled`, `not_connected`, `needs_reconnect`, `unavailable`),
   * or null when the run does not use saved logins for another reason (an isolated benchmark trial, an AI app that does not allow them).
   */
  savedLoginsState?: string | null;
  /** E58.15: why the owner's provider cannot save a typed sign-in (null when it can, `saveLoginOn`). */
  saveLoginWhy?: SaveUnavailableCode | null;
}

/** `scheme://host[:port]` and the host of a page address, or null. */
function pageOf(url: string | null): { origin: string; site: string } | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? { origin: u.origin, site: u.host } : null;
  } catch {
    return null;
  }
}

/**
 * The server-built facts of a `credentials` card (E58.15): why no saved login was used, from the provider's registration and this run's
 * lookup of the page the browser reported (never the model's words); why "Save this sign-in" is not offered; and the near match the owner
 * may allow here in one tick (the built-in store only: a Vault's logins are changed in Vault). Null when there is nothing to say.
 */
export async function signInFacts(c: QuestionContext, pageUrl: string | null, offered: boolean): Promise<QuestionSignIn | null> {
  const secrets = c.d.secrets;
  if (!secrets) return null;
  const page = pageOf(pageUrl);
  const provider = await secrets.activeProvider(c.userId);
  // Why no saved login was used.
  let code: SignInReasonCode | null = reasonOfRegistration(c.savedLoginsState);
  let near: LookedUpLogin[] = [];
  const sl = c.memory.savedLogins;
  if (!code && c.savedLoginsState === 'registered' && sl && !sl.stopped) {
    if (sl.lookupFailed && (SIGN_IN_REASONS as readonly string[]).includes(sl.lookupFailed)) code = sl.lookupFailed as SignInReasonCode;
    else if (sl.lookup && page && sl.lookup.origin === page.origin) {
      code = (sl.lookup.reason as SignInReasonCode | null | undefined) ?? reasonOfLookup(sl.lookup, null);
      near = sl.lookup.logins.filter((l) => !l.exact);
    }
  }
  const vaultAddress = code && provider === 'vault' ? await secrets.providerAddress(c.userId) : null;
  const why = code
    ? {
        code,
        text: whyText({ code, site: page?.site ?? null, provider, near: near.map((l) => ({ name: l.name, savedFor: l.savedFor ?? [] })), registration: c.savedLoginsState }),
        fix: whyFix(code, provider, vaultAddress && /^https:\/\//.test(vaultAddress) ? vaultAddress : null),
      }
    : null;
  // The near match: exactly one login of this site, none for this address, and a provider that can add the address in one tick.
  const one = code === 'no_match_for_origin' ? nearMatchOf(near) : null;
  const nearMatch =
    one && page && page.origin.startsWith('https://') && (await secrets.canAddOrigin(c.userId))
      ? { itemId: one.itemId, name: one.name.slice(0, 200), savedFor: (one.savedFor ?? [])[0] ?? page.site, site: page.site, origin: page.origin }
      : null;
  // Why the card offers no "Save this sign-in".
  let saveCode: SaveUnavailableCode | null = null;
  if (!c.saveLoginOn) saveCode = c.saveLoginWhy ?? 'isolated';
  else if (!offered) saveCode = (await secrets.offerWhyNot(c.userId, pageUrl)) ?? null;
  const saveUnavailable = saveCode ? saveUnavailableOf(saveCode, { storeEnabled: provider === 'vault' && (await secrets.storeEnabled()) }) : null;
  if (!why && !saveUnavailable && !nearMatch) return null;
  return { why, saveUnavailable, nearMatch };
}

/** The box for an https page when the offer could not be built and nothing says why not (E58.24). Null: a reason line is shown instead. */
async function fallbackOffer(c: QuestionContext, pageUrl: string | null): Promise<{ site: string; provider: 'vault' | 'builtin' } | null> {
  const page = pageOf(pageUrl);
  if (!page || !page.origin.startsWith('https://') || !c.d.secrets) return null;
  try {
    if (await c.d.secrets.offerWhyNot(c.userId, pageUrl)) return null;
    return { site: page.site.slice(0, 255), provider: (await c.d.secrets.activeProvider(c.userId)) === 'vault' ? 'vault' : 'builtin' };
  } catch {
    return null;
  }
}

/** A goal that asks for a saved login (E58.9). */
const SAYS_SAVED_LOGIN = /\bsaved[ -]?log ?ins?\b|\bsaved (password|credentials)\b/i;

/** The card's hint (E58.9): server facts only (the task's switch, the owner's provider, the question's kind); never model text beyond the kind. */
async function savedLoginsHint(c: QuestionContext, spec: BrokerSpec): Promise<QuestionHint | null> {
  const off = c.savedLoginsOff;
  if (!off || !c.d.secrets) return null;
  const login = spec.kind === 'login' || spec.input === 'credentials';
  if (!login && !SAYS_SAVED_LOGIN.test(off.goal)) return null;
  return (await c.d.secrets.hasProvider(c.userId)) ? { kind: 'saved_logins_off', taskId: off.taskId } : null;
}

/** Whether answering the question needs the run's browser: a secret typed into a page, a sign-in, a takeover, a scan, a CAPTCHA or a passkey. */
function needsBrowser(spec: BrokerSpec): boolean {
  return spec.input === 'secret' || spec.input === 'credentials' || spec.input === 'takeover' || spec.input === 'scan' || spec.kind === 'captcha' || spec.kind === 'passkey' || spec.kind === 'login';
}

/** The question of the phone number gate (E64.10): a call whose outcome is unknown, asked again. Answered in the inbox, with no handoff. */
function isPhoneCallGate(gate: unknown): boolean {
  return Boolean(gate) && (gate as { category?: unknown }).category === 'phone_call';
}

/** What the model reads instead of a desktop scan on a machine with no Bluetooth (#924): Chrome's "use a phone" code cannot reach the phone there. */
export const NO_BLUETOOTH_SCAN =
  'This computer has no Bluetooth, so a phone cannot answer Chrome\'s "use a phone or tablet" passkey code here. Do not ask for a scan of it: ask for a takeover (kind passkey) instead.';

export function questionPort(c: QuestionContext): QuestionPort {
  return {
    parse(raw) {
      const parsed = questionSpecSchema.safeParse(raw);
      if (parsed.success) return { ok: true, spec: parsed.data as unknown as QuestionSpec };
      return { ok: false, message: parsed.error.issues.map((i) => `${i.path.join('.') || 'question'}: ${i.message}`).join('; ') };
    },
    prepare: (spec) => withAppOrigin(spec as unknown as BrokerSpec, c.run) as unknown as QuestionSpec,
    async scanCheck(source) {
      // Only Chrome's own passkey code needs the phone near the machine (#924); a code the page draws is scanned from anywhere.
      if (source !== 'desktop' || !c.sessionId()) return null;
      const s = await c.d.fabric.request<{ host_id?: string }>('GET', `/v1/sessions/${encodeURIComponent(c.sessionId())}`);
      if (!s.host_id) return null;
      const host = (await c.d.fabric.hosts()).find((h) => h.id === s.host_id);
      // Only a machine that said it has none: an older agent, or one that cannot tell, is asked as usual (the card warns).
      return host?.bluetooth === false ? NO_BLUETOOTH_SCAN : null;
    },
    async open(asked) {
      let spec = asked as unknown as BrokerSpec;
      const hint = await savedLoginsHint(c, spec).catch(() => null);
      if (hint) spec = { ...spec, hint };
      // A question that needs no browser is asked in the owner's inbox with no handoff (E39.7): a call through a connection they are asked to
      // approve, or any question of a run that has no browser yet. The run waits on it, and its answer resumes the run through its own id.
      // A phone call the owner is asked to place again (E64.10, an unknown outcome) needs no browser either.
      if (!needsBrowser(spec) && (spec.action || isPhoneCallGate(spec.gate) || !c.sessionId())) {
        if (!c.d.questions) throw new Error('questions are not available here');
        const q = await c.d.questions.create({ id: c.userId }, spec.action ? { ...spec, timeoutMs: QUESTION_TIMEOUT.maxMs, timeoutDefaulted: false } : spec, { askedBy: `run:${c.runId}`, runId: c.runId });
        return { handoffId: null, expiresAt: new Date(q.expiresAt), questionId: q.id };
      }
      if (!c.sessionId() && c.ensureSession) await c.ensureSession();
      // The sign-in page is read BEFORE the handoff opens (E58.23): while a handoff is pending the fabric refuses every action on the session
      // (409 handoff_pending), `tabs` included, so a read after it answered null and the card lost "Save this sign-in" (run 594e8ec7).
      const pageBefore = spec.input === 'credentials' ? ((await c.currentUrl?.().catch(() => null)) ?? null) : null;
      // E59.4 (#1295): a code the owner's phone may answer from a text message is bound to the site the browser is on now, read before the
      // handoff opens (as above). Only for an owner with a phone: anyone else's run reads nothing more and is unchanged.
      const phoneCodes = spec.kind === 'code' && spec.input === 'secret' && c.d.questions?.phoneCodesOn ? await c.d.questions.phoneCodesOn(c.userId).catch(() => false) : false;
      const codeSite = phoneCodes ? registrableDomain((await c.currentUrl?.().catch(() => null)) ?? null) : null;
      // The fabric's handoff lives as long as the question waits (E40.4): the agent's own time, or the administrator's default.
      const timeoutMs = c.d.questions ? await c.d.questions.resolveTimeoutMs(spec) : spec.timeoutMs;
      const created = await c.session.openHandoff(c.sessionId(), {
        timeoutMs,
        kind: spec.kind,
        prompt: spec.prompt,
        input: spec.input,
        choices: spec.options ?? [],
        constraints: spec.constraints,
        confirmLabel: spec.confirmLabel,
        denyLabel: spec.denyLabel,
        risk: spec.risk,
        rememberLabel: spec.rememberLabel,
        // The browser host keeps the typed password for ten minutes after the answer, so the owner can be offered to save it (E37.4b).
        ...(spec.input === 'credentials' && c.saveLoginOn ? { offerSave: true } : {}),
      });
      let mirrored: BrokerSpec = spec;
      const pageUrl = spec.input === 'credentials' ? (created.pageUrl ?? pageBefore) : null;
      if (spec.input === 'credentials' && c.saveLoginOn) {
        const sv = (c.memory.saveLogin ??= {});
        sv.offerable = [...(sv.offerable ?? []), created.id].slice(-5);
        // "Save this sign-in for <site>" on the card itself (E37.16): the site is the page the browser reported, never the model's words.
        // E58.24: whenever the server can save, the card shows the box. An offer that could not be built (a read that failed) while no
        // reason says why not is still offered for the page's https site: the box never disappears without a line saying why.
        const offer = (await c.d.secrets?.saveOfferFor?.(c.userId, pageUrl).catch(() => null)) ?? (await fallbackOffer(c, pageUrl));
        if (offer) mirrored = { ...spec, saveOffer: offer };
      }
      // Why the owner is asked, and why the card cannot offer to save (E58.15): server facts only. A failure leaves the card as it was.
      if (spec.input === 'credentials') {
        const signIn = await signInFacts(c, pageUrl, Boolean(mirrored.saveOffer)).catch(() => null);
        if (signIn) mirrored = { ...mirrored, signIn };
      }
      const questionId = await mirror(c.d, c.userId, c.runId, c.sessionId(), created, mirrored);
      if (questionId && codeSite) await c.d.questions?.recordPhoneCodeAsk(c.userId, questionId, codeSite);
      return { handoffId: created.id, expiresAt: created.expiresAt, questionId };
    },
  };
}
