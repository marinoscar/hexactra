// Binds the ports of a run to the console's services and builds its RunContext, tools and gates (E38.5). This is the one place that knows
// both the harness and the console: everything the loop and the tools reach is bound here.
import { randomUUID } from 'node:crypto';

import { ASK_TOPICS } from '../../approvals/approval-match';
import { readAppLimits } from '../../policies/policy-snapshot';
import { readRunInputs } from '../../tasks/task-params.schemas';
import { VISION_NOTES } from '@marinoscar/hexactra-browser-agent/round';
import type { BrowserHooks, BrowserState } from '@marinoscar/hexactra-browser-agent/context';
import type { AccountHost } from '@marinoscar/hexactra-browser-agent/account-hosts';
import type { SnapshotConnection } from '../../policies/policy-snapshot';
import { ScreenshotWindow } from '@marinoscar/hexactra-browser-agent/context-settings';
import { siteGate } from '@marinoscar/hexactra-browser-agent/gates';
import { riskGate } from '@marinoscar/hexactra-browser-agent/gates';
import { currentUrlOf } from '@marinoscar/hexactra-browser-agent/page';
import { domainAllowed } from '@marinoscar/hexactra-browser-agent/policy';
import { instructionsWithOutputs, outputsHandle, outputsNudge, outputsWrapUpNote } from '../outputs';
import { readOutputs } from '../../tasks/task-outputs.schemas';
import { BudgetTracker, FIRST_ROUND_HINT, GatePipeline, type LoopProfile, type Ports } from '@marinoscar/hexactra-agent';
import { createRunLoop, type RunLoop } from '@marinoscar/hexactra-agent/engine';
import { guidanceSummary } from '../trace';
import { readUsedSavedCards } from '../saved-cards';
import { readUsedSavedIdentity } from '../saved-identity';
import { readUsedSavedLogins } from '../saved-logins';
import { beginCardPay, cardCovers, endCardPay, type SavedCardToolsContext } from '../saved-card-tools';
import { FabricBrowser } from './fabric-browser';
import { restartBrowserMidRun } from './fresh-start';
import { openFabricSession } from './browser-session';
import { BrowserError } from '@marinoscar/hexactra-browser-agent/browser-port';
import { connectionGate } from './gates/connection-gate';
import { registerRunTools } from './run-tools';
import { assembleRunInput, observeRunRound } from './round-input';
import { roundStateView } from '@marinoscar/hexactra-browser-agent/round';
import { roundStatesPortFor } from './round-states-port';
import { decisionGateFor } from './decision-port';
import { browserDecisionProfile } from '@marinoscar/hexactra-browser-agent/decision';
import { attachableLine, expectsLine, offersBrowser, runContextLines, runInstructions } from './toolbox-line';
import { tabsLine } from '@marinoscar/hexactra-browser-agent/page';
import { mcpToolset } from './tools/connections/mcp';
import { DEFAULT_CONNECTION_READ_LIMITS } from './connections/memory';
import { GOAL_RUN_HOP_MARGIN_MS, GOAL_RUN_MAX_RUNTIME_MS } from '../goal-run.enqueue';
import type { HostContext, HostExt } from './context';
import type { HostDeps } from './deps';
import { eventsPort } from './events-port';
import { approvalPort } from './approvals-port';
import { AiModelPort } from './model-port';
import { PrismaRunStore } from './prisma-run-store';
import { stepScreenshotOf } from './files/document-port';
import { picturesPort } from './pictures-port';
import { policyPort } from './policy-port';
import { questionPort } from './question-port';
import { readMasking } from './read-masking';
import { aboutOwner } from './about-owner';
import { buildSavedCardContext } from './card-context';
import { mailContextLines } from './mail-context';
import { benchmarkIsolated, benchmarkReadsLearned, runLimits } from './run-limits';
import { priceTable } from './policy-snapshot';
import { controlPort } from './control-port';
import type { RunStart } from './start';
import { buildSavedCardTools } from './tools/saved-card-tools';
import { savedIdentityTools } from './tools/saved-identity';
import { savedLoginTools } from './tools/saved-logins';
import { passkeyTools } from './tools/passkeys';
import { proposeMemory, proposeSavingLogin } from './tools/propose';
import { signInTyped } from './save-sign-in';
import { kgraphObserverFor } from './kgraph/kgraph-observer';
import { surfaceCapture } from './kgraph/surface';
import { subProcedures } from './kgraph/sub-procedure';
import { procedureTools, proceduresFamily } from './tools/procedures';
import { everydayBinding } from './kgraph/everyday';
import { runCandidateSites, SITE_FACT_MODES, siteFactsBinding, siteFactsReadOnlyBinding } from './kgraph/site-facts';
import { webFamily, webSiteGate, webTools } from '@marinoscar/hexactra-web-agent';
import { readSnapshotWeb } from './web-availability';
import { bindWeb, earlierWebCalls, webSites } from './web-port';
import { bindWebSave } from './web-save-port';
import { skillsBinding } from './skills';
import { filesFamily, filesGates, filesTools } from '@marinoscar/hexactra-files-agent';
import { fileOwnerOf, readSnapshotFiles } from './files-availability';
import { bindFiles, downloadsStartedHook } from './files-port';
import { givenFilesLines } from './files/given';
import { phoneFamily, phoneNumberGate, voiceTools } from '@marinoscar/hexactra-voice-agent';
import { readSnapshotVoice } from './voice-availability';
import { givenLinkIds } from './tools/connections/given-links';
import { bindVoice, chatMessagesOf, ownerTexts } from './voice-port';

export interface BuiltRun {
  /** The harness's loop for this run: `loop.run(profile)` drives it. */
  loop: RunLoop<HostContext['memory'], HostExt>;
  ctx: HostContext;
  profile: LoopProfile<HostContext>;
}

export async function buildRun(d: HostDeps, s: RunStart): Promise<BuiltRun> {
  const { run, db, userId, orgId, lease, tr, stop, session, memory, snapshot, stall, flags } = s;
  const sessionRef = { id: s.sessionId };
  const sessionId = () => sessionRef.id;
  const app = snapshot.appLimits ?? readAppLimits(run.appLimits);
  const policy = policyPort(snapshot, Boolean(d.modelTiers));
  const effective = policy.policy.effectiveBudget;
  // Starts from what the run already used in earlier jobs and chunks, so a continued run never gets a fresh budget.
  const tracker = new BudgetTracker(effective, {
    actions: run.stepCount,
    modelCalls: run.modelCalls,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    costUsd: Number(run.costUsd),
    costKnown: run.costKnown,
    activeMs: run.activeMs,
    warned: memory.warned,
    overNoticed: memory.overNoticed,
  });
  // Context efficiency (#406): every knob is the run's own snapshot, never a constant.
  const context = snapshot.spec.context;
  const shotWindow = new ScreenshotWindow(context.screenshotsKept, context.pruneBatch);

  const unattended = !run.conversationId && run.trigger !== 'chat';
  // The run's own opt-ins: its task's, its chat's, or (a benchmark trial, which has neither) the ones its starter wrote (`run-limits.ts`).
  const own = runLimits(run);
  const allowedDomains = own.allowedDomains;
  const appDomains = app?.allowedDomains ?? [];
  const sites = {
    allowed: (url: string) => domainAllowed(url, allowedDomains) && domainAllowed(url, appDomains),
    text: [allowedDomains.join(', ') || null, appDomains.length ? `the app's: ${appDomains.join(', ')}` : null].filter(Boolean).join('; '),
  };
  // Web search (E50.7): bound only when the snapshot says it is on; the allowed sites bind web_fetch and filter web_search, never remove them.
  // With agent files on as well, `web_fetch` can keep a body as a stored file (E57.22): the sink is bound here, where the two toolsets meet.
  const fileOwner = fileOwnerOf({ userId, trigger: run.trigger, context: run.context });
  const snapshotFiles = readSnapshotFiles(snapshot);
  const web = await bindWeb(d, {
    userId,
    orgId,
    runId: run.id,
    web: readSnapshotWeb(snapshot),
    sites: webSites(sites.allowed, allowedDomains, appDomains),
    earlierCalls: () => earlierWebCalls(d.prisma, run.id),
    save: bindWebSave(d, { runId: run.id, chatId: run.conversationId ?? null, files: snapshotFiles, owner: fileOwner }),
  });
  // The phone (E64.10): bound only when the snapshot says it is on. The port reads the intent step and the budget of the live context.
  const live: { ctx: HostContext | null } = { ctx: null };
  const voice = await bindVoice(d, { userId, orgId, runId: run.id, voice: readSnapshotVoice(snapshot), run, connections: s.connections.list, appRun: app !== null, live: { stepSeq: () => live.ctx?.state.seq ?? run.stepCount, tracker }, secrets: { logins: flags.savedLogins, identity: flags.savedIdentity } });
  // The files and folders the owner gave by link: from their own text only, never the chat model's copy of it.
  const linkIds = s.connections.list.length > 0 ? givenLinkIds(ownerTexts(run, await chatMessagesOf(d, userId, run.conversationId))) : [];
  const used = { logins: readUsedSavedLogins(run.usedSavedLogins), identity: readUsedSavedIdentity(run.usedSavedIdentity), cards: readUsedSavedCards(run.usedSavedCards) };

  // A run with connections opens its browser at the first call that needs one (E39.7); a run without any opened it at its start.
  let opening: Promise<void> | null = null;
  const ensureSession = (): Promise<void> => {
    if (sessionRef.id) return Promise.resolve();
    opening ??= (async () => {
      const opened = await openFabricSession(d, session, run, flags.savedLogins || flags.saveLogin ? { ownerId: userId } : {});
      if (opened.kind === 'fail') throw new BrowserError(opened.error);
      sessionRef.id = opened.sessionId;
      if (opened.note) memory.log.push(opened.note);
      await db.run.updateMany({ where: { id: run.id }, data: { sessionId: opened.sessionId } });
    })().finally(() => {
      opening = null;
    });
    return opening;
  };
  const browser = new FabricBrowser(session, d.fabric, sessionId, s.connections.lazyBrowser ? ensureSession : undefined);
  const masking = readMasking(memory, browser, () => currentUrlOf(browser));
  // Agent files (E57.12): bound only when the snapshot says they are on. A run that never opens a browser gets the store tools, not the download ones.
  const files = bindFiles(d, { userId, runId: run.id, chatId: run.conversationId ?? null, files: snapshotFiles, owner: fileOwner, browser: s.connections.needsBrowser === 'never' ? null : browser, sites: webSites(sites.allowed, allowedDomains, appDomains), screenshot: stepScreenshotOf(d, run.id) });
  // The Knowledge Graph's capture (E46.5): bound only when the run's mode is learn or reuse; otherwise no observer at all. Its writes are
  // queued off the run's path and flushed by the store before the run pauses or finishes (#922).
  // A benchmark trial runs isolated (E56.1): nothing is captured from it, so a trial never becomes a site note another trial reads.
  const isolated = benchmarkIsolated(run);
  const observer = isolated ? undefined : await kgraphObserverFor(d, userId, run, false, (tool, args) => surfaceCapture(browser, browserState, tool, args));
  // E58.23: a sign-in the owner gives on a card is saved as it is typed (save on entry): no watch for the sign-in to work, no end-of-run card.
  const observerPort = observer;
  // E62.3: the owner's opt-in masked round record (an isolated trial: only when its benchmark asked). Off: no port, and the loop calls nothing.
  const roundStates = await roundStatesPortFor(d, userId, run);
  // E62.9: the decision gate, only for a run whose snapshot says decision_model or compare (through decisionPortFor). Standard: no port,
  // nothing constructed, and the loop is byte-identical.
  const decision = await decisionGateFor(d, snapshot, { userId, orgId, runId: run.id });
  const store = new PrismaRunStore(d, userId, run.id, lease, { run, session, sessionId: () => sessionRef.id, ...(observer ? { beforeSettle: () => observer.flush() } : {}) });
  const ports: Ports = {
    model: new AiModelPort(d.ai, userId, orgId),
    store,
    questions: questionPort({ d, userId, runId: run.id, run, session, sessionId, memory, saveLoginOn: flags.saveLogin && !isolated, savedLoginsState: flags.savedLoginsState ?? null, saveLoginWhy: isolated ? 'isolated' : (flags.saveLoginWhy ?? null), currentUrl: () => currentUrlOf(browser), savedLoginsOff: run.task && !run.task.useSavedLogins ? { taskId: run.task.id, goal: run.goal } : null, ...(s.connections.lazyBrowser ? { ensureSession } : {}) }),
    control: controlPort(stop, db, run.id),
    policy,
    events: eventsPort(d.tasks, d.notifier, userId, run),
    telemetry: tr,
    clock: { now: () => d.clock() },
    ids: { uuid: () => randomUUID() },
    approvals: approvalPort({ d, userId, orgId, run, currentUrl: () => currentUrlOf(browser), hasBrowser: () => Boolean(sessionRef.id), ...(s.asksEveryCommit ? { noSavedApprovals: true } : {}) }),
    pictures: picturesPort({ d, userId, runId: run.id, memory, browser, masking, hasBrowser: () => Boolean(sessionRef.id) }),
    ...(observerPort ? { observer: observerPort } : {}),
    ...(roundStates ? { roundStates } : {}),
    ...(decision ? { decision } : {}),
  };
  const browserState: BrowserState = { labels: new Map(), marks: new Map(), view: null };
  const identityParams = readRunInputs(run.inputs)?.identity ?? [];
  // With the file tools, an action that started a download says so after its result (`downloads_started`, #1144).
  const hooks: BrowserHooks = files ? { downloadsStarted: downloadsStartedHook } : {};
  // The second run of a paired comparison (E62.12): every commit-class click and upload asks the owner. Unset otherwise: nothing changes.
  if (s.asksEveryCommit) hooks.asksEveryCommit = () => true;
  // E58.20: an account site a connected account of the run covers is not opened in the browser (navigate answers the account tools).
  if (s.connections.list.length > 0) hooks.accountFor = (site) => accountFor(s.connections.list, site);
  const ext: HostExt = {
    browser,
    sites,
    state: browserState,
    shotWindow,
    observationChars: context.observationChars,
    // The opt-ins of the run's task, or of the chat that started it (#484); an ad-hoc run has none. An UNATTENDED run that signed in with a saved
    // login keeps it on whatever the task says, unless the task set `unattendedPayments: allow` (E37.3): it turns on the moment the run first uses one.
    confirmRisky: () => {
      const asks = own.confirmRiskyActions || app?.confirmPurchases === true;
      // A card was typed and the pay button is not pressed yet (E37.7): the click is gated, so the approval for the card is what lets it through.
      const cardTyped = memory.savedCards?.approval?.typed === true && memory.savedCards.approval.pay !== 'done';
      return asks || cardTyped || s.asksEveryCommit === true || (used.logins.length > 0 && unattended && (run.task?.unattendedPayments ?? 'ask') !== 'allow');
    },
    sensitiveParams: () => [...(readRunInputs(run.inputs)?.sensitive ?? []), ...(flags.savedIdentity ? [] : identityParams.map((p) => ({ key: p.key, label: p.label })))],
    masking,
    hooks,
    // What this run must return (E39.5): the task's outputs as they were when the run started.
    outputs: outputsHandle(readOutputs(run.outputsSpec)),
    d,
    db,
    fabric: { session, sessionId },
    run: { task: run.task, inputs: run.inputs, origin: run.origin, clientName: run.clientName },
    clientLabel: app?.clientName ?? 'Hexactra',
    unattended,
    appConfirmsPurchases: app?.confirmPurchases === true,
    ...(s.asksEveryCommit ? { asksEveryCommit: true } : {}),
    used,
    // The connections the run may use (E39.7), fixed at its start, and what it may read through them (the policy's context section).
    connections: { list: s.connections.list, needsBrowser: s.connections.needsBrowser, lazyBrowser: s.connections.lazyBrowser, ...(linkIds.length > 0 ? { givenLinkIds: linkIds } : {}), limits: { messages: context.connectionReadMessages ?? DEFAULT_CONNECTION_READ_LIMITS.messages, chars: context.connectionReadChars ?? DEFAULT_CONNECTION_READ_LIMITS.chars, ...(context.connectionFileBytes !== undefined ? { connectionFileBytes: context.connectionFileBytes } : {}) } },
    flags,
    ...(web ? { web } : {}),
    ...(files ? { files } : {}),
    ...(voice ? { voice } : {}),
    ...(d.busySleep ? { busySleep: d.busySleep } : {}),
  };
  // Routing steps (#405) take a `seq` but are not actions: the sequence runs ahead of `stepCount` by their number.
  const newest = await store.newestSeq();
  const loop = createRunLoop<HostContext['memory'], HostExt>(ports, {
    run: { id: run.id, userId, orgId, goal: run.goal, trigger: run.trigger, taskId: run.taskId ?? null, conversationId: run.conversationId ?? null },
    memory,
    state: {
      stepCount: run.stepCount,
      seq: Math.max(run.stepCount, newest),
    },
    tracker,
    stall,
    tier: s.tier,
    startTier: snapshot.spec.models.startTier,
    active: s.active,
    prices: await priceTable(d, userId),
    // This job hands the run on a little before its lease runs out.
    hopAfterMs: GOAL_RUN_MAX_RUNTIME_MS - GOAL_RUN_HOP_MARGIN_MS,
    startedAt: s.jobStartedAt,
    ext,
  });
  const ctx: HostContext = loop.context;
  live.ctx = ctx;

  // The saved cards' own context: the rules of a card are in saved-card-tools; this hands them the run's helpers.
  const cardCtx: SavedCardToolsContext = buildSavedCardContext(ctx);
  Object.assign(hooks, {
    covers: (target) => cardCovers(memory.savedCards, target as never),
    payBegin: (target) => beginCardPay(cardCtx, target as never),
    payEnd: (ok) => endCardPay(cardCtx, ok),
    savedApprovalBlocked: () => app?.confirmPurchases === true || Boolean(memory.savedCards?.paymentUnknown) || s.asksEveryCommit === true,
    // The owner's own sign-in was typed (E37.4b, E37.16): remember which one, the page it was typed on as the browser host reports it (never
    // the model's words) and what the owner chose for it on the card, so a ticked sign-in is saved once it works and an unticked one is not.
    secretTyped: ({ handoffId }) => signInTyped(ctx, handoffId),
    // E59.11 (#1317): a fresh browser before the harness retries a sign-in that kept loading (the same restart as a run's fresh start).
    restartBrowser: () => restartBrowserMidRun(d, session, { id: run.id, profile: run.profile }, sessionRef.id),
  } satisfies BrowserHooks);

  // The owner's learned procedures as tools (E46.22): only when the run's Knowledge Graph mode is reuse; otherwise not even constructed.
  const isTaskRun = run.taskId !== null && run.trigger !== 'chat' && !run.conversationId;
  const kgMode: string = !isolated && d.kgraph && (d.kgraphStore || d.kgraphSiteFacts) ? await d.kgraph.modeFor({ userId, taskId: run.taskId ?? null, run: { isTaskRun } }) : 'off';
  const reuse = Boolean(d.kgraphStore) && kgMode === 'reuse';
  // The everyday switch (E46.28): a chat or one-off run is offered the owner's procedures that fit its goal, and a block naming them. Off: null,
  // and nothing below changes.
  // An isolated benchmark trial (E56.1) gets none, unless its benchmark reads what the owner learned (E56.2): then read only.
  const readsLearned = isolated && benchmarkReadsLearned(run);
  const everyday = reuse || (isolated && !readsLearned)
    ? null
    : await everydayBinding(d, userId, isTaskRun, { run: { id: run.id, goal: run.goal, taskId: run.taskId ?? null, inputs: run.inputs }, allowedDomains: [...allowedDomains, ...appDomains], connections: s.connections.list, profile: () => profile, ...(readsLearned ? { readOnly: true } : {}) });
  const procedures = reuse ? { tools: procedureTools(subProcedures(d, userId, run.taskId ?? null, run.inputs, () => profile)), family: proceduresFamily } : (everyday?.procedures ?? null);
  // Site facts (E46.31, E46.32): the "About these sites" block and the tools, only in a learn, reuse or everyday run (E46.28's binding is
  // non-null exactly then); otherwise not even constructed.
  const factMode = SITE_FACT_MODES.has(kgMode) ? kgMode : everyday ? 'everyday' : null;
  const facts = readsLearned
    ? await siteFactsReadOnlyBinding(d, userId, run, await runCandidateSites(d, userId, run, [...allowedDomains, ...appDomains]))
    : factMode
      ? await siteFactsBinding(d, userId, run, factMode, await runCandidateSites(d, userId, run, [...allowedDomains, ...appDomains]))
      : null;
  const siteFacts = facts?.tools ?? null;
  // The owner's skills (#1008): null without a fitting one (or with a switch off), and then nothing below changes.
  const skills = isolated ? null : await skillsBinding(d, userId, run, memory.context, [...allowedDomains, ...appDomains], s.connections.list);
  // The tools, in the order the model has always been offered them (one function, shared with the scenario kit).
  const registry = registerRunTools<HostContext>({
    needsBrowser: s.connections.needsBrowser,
    proposeMemory: d.proposals && !isolated ? proposeMemory : null,
    proposeSavingLogin: flags.saveLogin && !isolated ? proposeSavingLogin : null,
    savedLogins: flags.savedLogins ? savedLoginTools : null,
    savedIdentity: flags.savedIdentity ? savedIdentityTools : null,
    savedCards: flags.savedCards ? buildSavedCardTools(cardCtx) : null,
    passkeys: flags.passkeys ? passkeyTools : null,
    connections: s.connections.list.length > 0 && Boolean(d.connections),
    ...(s.connections.list.length > 0 ? await mcpToolset(d, userId, s.connections.list, { files: files !== null }).then((m) => ({ mcp: m.tools, mcpFamilies: m.families })) : { mcp: [] }),
    web: web ? { tools: webTools as never, family: webFamily as never } : null,
    files: files ? { tools: filesTools as never, family: filesFamily as never } : null,
    voice: voice ? { tools: voiceTools as never, family: phoneFamily as never } : null,
    procedures,
    siteFacts,
    skills,
  });

  // A run an email started (E39.8): a reference to the message, never its content.
  const mailLines = await mailContextLines(d, userId, run.context, registry.get('mail_read') !== undefined);
  // The files the owner gave the run (E57.6): one line of data, only with the file tools; none given, no line.
  const givenFiles = givenFilesLines(files !== null, run.context);
  // The chat's hint of what the job needs (E41.3): shown with the run's connections only, and never authority.
  const hint = expectsLine(memory.expects, s.connections.list.length > 0);
  const profile: LoopProfile<HostContext> = {
    // The shared instructions, then (for a task with outputs) the list of what to return: the same text every round (the stable prefix, #406).
    instructions: instructionsWithOutputs(runInstructions(registry, ctx, ASK_TOPICS), readOutputs(run.outputsSpec)),
    registry,
    pipeline: new GatePipeline<HostContext>([siteGate as never, riskGate as never, connectionGate as never, ...(web ? [webSiteGate as never] : []), ...(files ? (filesGates as never as never[]) : []), ...(voice ? [phoneNumberGate as never] : [])]),
    visionNotes: VISION_NOTES,
    // The screen, and the file pages file_view asked to see (E58.18): one function shared with the scenario kit.
    observe: (c) => observeRunRound(c),
    assembleInput: assembleRunInput,
    // The allowed sites (with a browser only), the toolbox line (E41.2), then the email that started the run.
    contextLines: (c) => runContextLines(registry, c, [...givenFiles, ...mailLines, ...(hint ? [hint] : [])]),
    firstRoundHint: () => FIRST_ROUND_HINT,
    // The pictures the agent can attach (E41.4): in the volatile tail, never in the cached prefix.
    statusLines: async (c) => {
      const line = attachableLine((await c.ports.pictures?.listSteps?.()) ?? []);
      // E54.2: with `delta` results, the open tabs (when there are several), so the model does not spend turns on `tabs`.
      const tabs = c.ports.policy.policy.actionResults === 'delta' && offersBrowser(registry, c) ? await tabsLine(c as never) : null;
      return [...(line ? [line] : []), ...(tabs ? [tabs] : [])];
    },
    summarizeGuidance: guidanceSummary,
    // The memories, then the owner's skills that fit (#1008), then "About these sites" (E46.32), then (everyday, E46.28) the saved procedures
    // that may fit: all in the stable prefix.
    aboutOwner: [isolated ? '' : await aboutOwner(d, userId, run, memory.context), skills?.block ?? '', facts?.block ?? '', everyday?.block ?? ''].filter(Boolean).join('\n\n'),
    beforeImplicitFinish: (c) => outputsNudge(c.ext.outputs, c.memory),
    wrapUpNote: (c) => outputsWrapUpNote(c.ext.outputs),
    // E58.9: a run stuck on a page asks the owner to take over instead of failing, when it has a browser. Never a benchmark trial (a measurement).
    canTakeOver: (c) => !isolated && offersBrowser(registry, c) && c.ext.browser.hasSession?.() !== false,
    // E62.3: what a round showed the model, for the round record. Only with the record on; otherwise the profile is as before.
    ...(roundStates ? { roundState: (c: HostContext, o: Parameters<typeof roundStateView>[1]) => roundStateView(c as never, o) } : {}),
    // E62.9: the browser's templates and action mapping for the decision gate. Only with the gate bound; otherwise the profile is as before.
    ...(decision ? { decision: browserDecisionProfile as never } : {}),
  };
  return { loop, ctx, profile };
}

/** E58.20 (#1254): the run's connected account that does this kind of work at this provider (its read switch is on), or null. */
const SERVICE_READ: Record<AccountHost['service'], string> = { mail: 'mail_read', calendar: 'calendar_read', files: 'docs_read', contacts: 'contacts_read' };
export function accountFor(list: readonly SnapshotConnection[], site: AccountHost): string | null {
  return list.find((c) => c.provider === site.provider && c.capabilities.includes(SERVICE_READ[site.service]))?.label ?? null;
}
