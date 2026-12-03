// A fresh browser for each new chat and each task (E40.5, #689): the host binding of the package's rules. Before a run uses a newly
// opened session, the profile's browser is restarted on its host (the fleet's `restart_browser` command; the profile and its sign-ins
// stay) and the tabs Chrome restored are closed, leaving one blank tab. Never when another session uses the same profile on that host.
// Never fails the run: a failure is logged and the run goes on with the browser as it is.
import { freshStartDecision, freshStartSummary, profileShared, tabsToClose, type ListedSession } from '@marinoscar/hexactra-browser-agent';

import type { FabricSession } from '../fabric-session';
import type { HostDeps } from './deps';

/** How long the host may take to close and start the browser again. */
const RESTART_TIMEOUT_MS = 90_000;

export interface FreshStartRun {
  id: string;
  profile: string;
  trigger?: string | null;
  conversationId?: string | null;
  createdAt?: Date;
}

interface CommandView {
  state: string;
  error?: string;
  /** The node's answer: since #1255, the extension that runs after the restart (`extension`). */
  result?: { extension?: unknown } | null;
}

/** A dotted extension version from the node, or null (never free text in a step). */
function extensionOf(cmd: CommandView): string | null {
  const v = cmd.result?.extension;
  return typeof v === 'string' && /^[0-9][0-9.]{0,39}(\+[0-9a-f]{1,12})?$/.test(v) ? v : null;
}

/** Records the outcome as a step of the run (not an action). Never throws. */
async function recordStep(d: HostDeps, runId: string, summary: string, ok: boolean): Promise<void> {
  try {
    const last = await d.prisma.runStep.aggregate({ where: { runId }, _max: { seq: true } });
    await d.prisma.runStep.create({ data: { runId, seq: (last._max.seq ?? 0) + 1, kind: 'browser', action: 'fresh_start', ok, summary, durationMs: 0 } });
  } catch (e) {
    d.log.warn(`run ${runId}: could not record the fresh start: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Restart the profile's browser for a new chat or task, then close the restored tabs. Returns the line the agent reads (null when
 * nothing was done). `resumed`: the run had a browser before (a paused run whose session ended keeps its place, it is not a new start).
 */
export async function freshStart(d: HostDeps, session: FabricSession, run: FreshStartRun, sessionId: string, opts: { resumed: boolean }): Promise<string | null> {
  try {
    const earlierChatRuns = run.trigger === 'chat' && run.conversationId ? await d.prisma.run.count({ where: { conversationId: run.conversationId, id: { not: run.id }, ...(run.createdAt ? { createdAt: { lt: run.createdAt } } : {}) } }) : 0;
    const decision = freshStartDecision({ trigger: run.trigger ?? 'manual', earlierChatRuns, resumed: opts.resumed });
    if (!decision.restart) return null;

    const out = await restartProfileBrowser(d, session, run.profile, sessionId);
    if (!out.restarted) {
      await recordStep(d, run.id, freshStartSummary({ restarted: false, why: 'shared' }), true);
      d.log.log(`run ${run.id}: profile ${run.profile} is in use by another session; browser not restarted`);
      return null;
    }
    const summary = freshStartSummary({ restarted: true, closedTabs: out.closedTabs }) + (out.extension ? `; browser extension ${out.extension}` : '');
    await recordStep(d, run.id, summary, true);
    d.log.log(`run ${run.id}: ${summary}`);
    return 'The browser was restarted for this run and is on a blank tab; sign-ins of the profile are kept.';
  } catch (e) {
    d.log.warn(`run ${run.id}: fresh browser start skipped: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * Restart the profile's browser on its node and leave one blank tab (the fleet's `restart_browser`; the profile and its sign-ins stay).
 * Not when another live session uses the same profile on that host (`shared`). Throws when the fabric cannot do it.
 */
export async function restartProfileBrowser(d: HostDeps, session: FabricSession, profile: string, sessionId: string): Promise<{ restarted: true; closedTabs: number; extension: string | null } | { restarted: false; why: 'shared' }> {
  const listed = await d.fabric.request<{ sessions: ListedSession[] }>('GET', '/v1/sessions');
  const own = listed.sessions.find((s) => s.id === sessionId);
  if (!own) throw new Error('the session is not listed');
  if (profileShared(listed.sessions, { id: sessionId, hostId: own.host_id, profile })) return { restarted: false, why: 'shared' };

  const cmd = await d.fabric.request<CommandView>('POST', `/v1/hosts/${encodeURIComponent(own.host_id)}/commands`, {
    body: { command: { type: 'restart_browser', profile }, timeout_ms: RESTART_TIMEOUT_MS },
    timeoutMs: RESTART_TIMEOUT_MS + 10_000,
  });
  if (cmd.state !== 'succeeded') throw new Error(cmd.error ?? `the restart ${cmd.state}`);

  // Chrome restores the tabs it had: open one blank tab and close the rest.
  const opened = await session.act(sessionId, { type: 'new_tab' });
  const keep = Number(opened.result?.tab_id);
  let closed = 0;
  if (opened.state === 'succeeded' && Number.isInteger(keep)) {
    const listing = await session.act(sessionId, { type: 'tabs' });
    for (const tabId of tabsToClose((listing.result?.tabs as { id?: unknown }[] | undefined) ?? [], keep)) {
      const r = await session.act(sessionId, { type: 'close_tab', tab_id: tabId }).catch(() => null);
      if (r?.state === 'succeeded') closed += 1;
    }
  }
  // The extension the browser runs now (#1255): the node brings it up to the released one when it starts the browser.
  return { restarted: true, closedTabs: closed, extension: extensionOf(cmd) };
}

/**
 * The `restartBrowser` hook (E59.11, #1317): the same restart in the middle of a run, before the harness retries a sign-in that kept loading.
 * The toolset records the step with these words. Never throws.
 */
export async function restartBrowserMidRun(d: HostDeps, session: FabricSession, run: { id: string; profile: string }, sessionId: string | null): Promise<{ restarted: boolean; summary: string }> {
  if (!sessionId) return { restarted: false, summary: 'Could not restart the browser; continued with it as it was' };
  try {
    const out = await restartProfileBrowser(d, session, run.profile, sessionId);
    if (!out.restarted) return { restarted: false, summary: 'Did not restart the browser: another session is using the same profile' };
    const summary = `Restarted the browser to sign in again (the profile and its sign-ins are kept${out.closedTabs ? `; closed ${out.closedTabs} old tab${out.closedTabs === 1 ? '' : 's'}` : ''})${out.extension ? `; browser extension ${out.extension}` : ''}`;
    d.log.log(`run ${run.id}: ${summary}`);
    return { restarted: true, summary };
  } catch (e) {
    d.log.warn(`run ${run.id}: browser restart before the sign-in retry failed: ${e instanceof Error ? e.message : String(e)}`);
    return { restarted: false, summary: 'Could not restart the browser; continued with it as it was' };
  }
}
