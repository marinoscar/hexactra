// A verification code sent by email, typed without anyone reading it (E58.9, #1223; owner decision "nothing manual").
//
// When a site says it emailed a one-time code and the owner has a mail account switched on with read, `type_email_code` looks for the newest
// message from that site (its sender's domain is the page's site, received in the last few minutes; a few polls while it arrives), takes the
// code out of it on the server, and has the fabric type it: the server opens a `secret` handoff on the run's browser session, answers it
// itself with the code, and the fabric types that answer (`type_secret`), as it types a code the owner gives. The code never reaches the
// model, a step, the run's memory, a log, a span or a notification; the step names the sender's domain and when the message arrived. A code
// by text message or from an app is still the owner's to give (no capability reads it).
import { z } from 'zod';

import { registrableDomain } from '../../../approvals/approval-match';
import { clip, defineRunnerTool, type RunnerTool } from '@marinoscar/hexactra-agent';
import { currentUrl } from '@marinoscar/hexactra-browser-agent/page';
import { waitWhileBusy } from '@marinoscar/hexactra-browser-agent';
import type { HostContext } from '../context';
import { callConnection, offers, pickConnection, recordStep } from './connections/support';

/** How far back a message may have arrived (the code was asked for just before the tool is called). */
export const EMAIL_CODE_WINDOW_MS = 10 * 60_000;
/** How many times the mailbox is asked while the message arrives, and how long apart. */
export const EMAIL_CODE_POLLS = 6;
export const EMAIL_CODE_POLL_MS = 10_000;
/** Most codes typed from email in one run (a wrong code three times is the owner's to look at). */
export const MAX_EMAIL_CODES = 3;

const KEYWORD = /(verification|verify|security|one[- ]?time|sign[- ]?in|log[- ]?in|login|access|confirmation|confirm|passcode|otp|pin|code)/i;
const DIGITS = /(?<![\w.,/-])(\d{4,8})(?![\w,/-]|\.\d)/g;
const MIXED = /(?<![\w-])([A-Z0-9]{6,8})(?![\w-])/g;

/**
 * The code in a message (E58.9), or null: the first 4–8 digit number (or 6–8 capital letters and digits with at least one digit) within
 * 200 characters after a word such as "code", "verification" or "one-time", the subject first. A year, a price or a phone number is not
 * taken: digits next to `.`, `,`, `/` or `-` are skipped, and a 4-digit 19xx/20xx is not a code. Pure.
 */
export function extractEmailCode(subject: string, text: string): string | null {
  for (const part of [subject, text]) {
    const s = String(part ?? '').slice(0, 20_000);
    const kw = new RegExp(KEYWORD.source, 'gi');
    for (let m = kw.exec(s); m; m = kw.exec(s)) {
      const window = s.slice(m.index, m.index + 200);
      for (const re of [DIGITS, MIXED]) {
        const r = new RegExp(re.source, 'g');
        for (let c = r.exec(window); c; c = r.exec(window)) {
          const code = c[1]!;
          if (re === MIXED && !/\d/.test(code)) continue;
          if (re === MIXED && /^\d+$/.test(code)) continue;
          if (/^(19|20)\d\d$/.test(code)) continue;
          return code;
        }
      }
    }
  }
  return null;
}

/** Whether a sender's address belongs to the page's site: the same registrable domain, or the site's name in the sender's domain (att.com, att-mail.com). Pure. */
export function senderMatchesSite(address: string | null | undefined, site: string): boolean {
  const domain = String(address ?? '').toLowerCase().split('@')[1] ?? '';
  if (!domain || !site) return false;
  const reg = registrableDomain(`https://${domain}`);
  if (reg === site) return true;
  const name = site.split('.')[0]!;
  return name.length >= 3 && (reg ?? domain).split('.')[0]!.split('-').includes(name);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const typeEmailCode = defineRunnerTool({
  name: 'type_email_code',
  group: 'secrets',
  family: 'accounts',
  description:
    "When the page says it sent a one-time code by EMAIL, type it from the owner's mailbox: the newest message from this site in the last few minutes is found, the code is taken out of it and typed into the field you name with real keystrokes. You never see the code. Use it before asking the owner for an emailed code. Not for a code by text message or from an app. `submit` presses Enter after typing.",
  parameters: z.object({ selector: z.string().min(1).max(2000), submit: z.boolean(), connection: z.string().max(100).nullable().describe('The mail account, from connections_list; null: the only one that can read mail') }),
  available: (ctx: HostContext) => offers(ctx, 'mail_read') && ctx.ext.browser.hasSession?.() !== false,
  execute: async (ctx: HostContext, { selector, submit, connection }) => {
    const refused = await ctx.preflight();
    if (refused) return refused;
    const started = Date.now();
    const args = { selector, submit };
    const mem = ctx.memory as { emailCodes?: number };
    if ((mem.emailCodes ?? 0) >= MAX_EMAIL_CODES) {
      await recordStep(ctx, 'type_email_code', started, args, false, 'refused: codes from email were already typed 3 times in this run');
      return `A code from email was already typed ${MAX_EMAIL_CODES} times in this run. Do not try again: ask the owner (request_human, kind "code").`;
    }
    const site = registrableDomain(await currentUrl(ctx as never));
    if (!site) return 'The page has no web address to match an email sender to. Ask the owner for the code.';
    const picked = await pickConnection(ctx, connection, 'mail_read', false);
    if (!picked.ok) return picked.text;
    const target = { id: picked.live.id, label: picked.live.label };
    const sleepFor = (ctx.ext as { emailCodeSleep?: (ms: number) => Promise<void> }).emailCodeSleep ?? sleep;
    let found: { code: string; from: string; at: string | null } | null = null;
    for (let i = 0; i < EMAIL_CODE_POLLS && !found; i += 1) {
      if (i > 0) await sleepFor(EMAIL_CODE_POLL_MS);
      if (ctx.ports.control.requested || ctx.ports.control.pauseRequested) return 'Stopped.';
      const after = new Date(ctx.ports.clock.now() - EMAIL_CODE_WINDOW_MS).toISOString();
      const got = await callConnection(ctx, target, 'mail', (m) => m.search({ after, pageSize: 10 }));
      if (!got.ok) {
        await recordStep(ctx, 'type_email_code', started, args, false, `could not read the mailbox: ${clip(got.text, 200)}`);
        return got.text;
      }
      // Newest first, from the site, not refused by the provider's own sender check.
      const fromSite = got.value.items.filter((m) => m.from && senderMatchesSite(m.from.address, site) && m.senderAuth !== 'fail').sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
      for (const m of fromSite.slice(0, 3)) {
        const full = await callConnection(ctx, target, 'mail', (c) => c.get(m.id, { body: 'text' }));
        if (!full.ok) continue;
        const code = extractEmailCode(full.value.subject ?? '', full.value.text ?? '');
        if (code) {
          found = { code, from: (m.from!.address.split('@')[1] ?? site).toLowerCase(), at: m.date ?? null };
          break;
        }
      }
    }
    if (!found) {
      await recordStep(ctx, 'type_email_code', started, args, false, `no code from ${site} in the mailbox in the last 10 minutes`);
      return `No email with a code from ${site} arrived in the last 10 minutes. Ask the owner for the code (request_human, kind "code", input "secret").`;
    }
    mem.emailCodes = (mem.emailCodes ?? 0) + 1;
    const session = ctx.ext.fabric.session;
    const sessionId = ctx.ext.fabric.sessionId();
    let handoffId: string;
    try {
      // The server's own handoff, answered at once: not a question, so nobody is notified; the fabric holds the code as it holds any secret answer.
      handoffId = await session.createHandoff(sessionId, { kind: 'code', prompt: 'The verification code from the email (typed by the agent).', input: 'secret', timeoutMs: 120_000 } as never);
      await session.respond(handoffId, { outcome: 'completed', value: found.code, answeredBy: `run:${ctx.run.id}`, channel: 'email_code' });
    } catch (e) {
      await recordStep(ctx, 'type_email_code', started, args, false, 'the browser could not take the code');
      return `The browser could not take the code (${clip(e instanceof Error ? e.message : String(e), 200)}). Ask the owner for it.`;
    }
    found.code = '';
    await ctx.setActivity('acting', { action: { type: 'type', selector, secret: '', submit } });
    let op;
    try {
      op = await session.typeSecret(sessionId, { handoffId, selector, clear: true, submit });
    } catch (e) {
      op = { state: 'failed', error: e instanceof Error ? e.message : String(e) };
    } finally {
      await ctx.setActivity('thinking');
    }
    if (op.state !== 'succeeded') {
      await recordStep(ctx, 'type_email_code', started, args, false, `could not type the code: ${clip(String(op.error ?? op.state), 200)}`);
      return `Could not type the code: ${clip(String(op.error ?? op.state), 300)}`;
    }
    // Secret typing: the step says where the code came from, never what it was; the stall detector does not see it.
    await ctx.record('action', 'type_email_code', args, true, `typed the code from an email from ${found.from}${found.at ? ` (received ${found.at})` : ''}`, started, undefined, { secret: true });
    const waited = submit ? await waitWhileBusy(ctx as never) : '';
    return `Typed the code from the email from ${found.from}${submit ? ' and submitted' : ''}. Check the page.${waited}`;
  },
}) as unknown as RunnerTool<HostContext>;
