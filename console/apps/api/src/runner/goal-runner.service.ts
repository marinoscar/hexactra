import { Inject, Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AiService } from '@marinoscar/platform-api/ai';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';

import { AgentFilesService } from '../agent-files/agent-files.service';
import { ApprovalRulesService } from '../approvals/approval-rules.service';
import { ConnectionCapabilities } from '../connections/connection-capabilities.service';
import { McpRunService } from '../connections/mcp/mcp-run.service';
import { ASK_TOPICS } from '../approvals/approval-match';
import { FabricClient } from '../fabric/fabric.client';
import { MemoryContext } from '../memories/memory-context';
import { MemoryProposals } from '../memories/memory-proposals.service';
import { SkillContext } from '../skills/skill-context';
import { PolicyModelCheck } from '../policies/policy-model-check';
import { ModelTiersService } from '../policies/model-tiers.service';
import { PolicyResolver } from '../policies/policy.resolver';
import { PrismaService } from '../prisma/prisma.service';
import { QuestionsService } from '../questions/questions.service';
import { RunSecretsService } from '../secrets/run-secrets.service';
import { RUN_ARTIFACT_STORE, type RunArtifactStore } from '../tasks/run-delete.service';
import { RunNotifier } from '../tasks/run-notifier';
import { RunTraceService } from '../tasks/run-trace.service';
import { TasksService } from '../tasks/tasks.service';
import { AgentTrace } from './agent-trace';
import { browserFamilies } from '@marinoscar/hexactra-browser-agent/families';
import { browserInstructions } from '@marinoscar/hexactra-browser-agent/instructions';
import { LeaseLost, RunLease } from './lease';
import type { RunOutcome } from '@marinoscar/hexactra-agent';
import { RunStopSignal } from './stop-signal';
import { AGENT, ATTR } from './trace-attributes';
import { beforeLoop } from './host/before-loop';
import { buildRun } from './host/build-context';
import { KgraphAfterRun } from '../kgraph/kgraph-compile.job';
import { KgraphEnabledService } from '../kgraph/kgraph-enabled.service';
import { PrismaProcedureStore } from '../kgraph/prisma-procedure-store';
import { KgraphSiteFactsService } from '../kgraph/site-facts.service';
import { KgraphSignInRoutines } from '../kgraph/sign-in-routines.service';
import { maybeReplay } from './host/kgraph/replay';
import { bindSignInRoutines } from './host/kgraph/sign-in-routine';
import type { HostDeps } from './host/deps';
import { policySnapshot } from './host/policy-snapshot';
import { RunRecorder, fabricRecorderCalls } from './host/run-recorder';
import { startRun } from './host/start';
import { WebFetchService } from '../web-search/fetch/web-fetch.service';
import { WebSearchService } from '../web-search/web-search.service';
import { RunAgentModeService } from '../decision-model/run-agent-mode.service';
import { DecisionGateService } from '../decision-model/decision-gate.service';
import { bindPhoneCallsCheck } from '../mcp/mcp.capabilities.service';
import { CallsService } from '../voice/calls/calls.service';
import { LiveCalls } from '../voice/calls/live-calls';
import { VoiceCredentials } from '../voice/voice.auth';
import { VoiceProviderRegistry } from '../voice/voice.registry';
import { VoiceSettingsService } from '../voice/voice-settings.service';
import type { RunVoiceDeps } from './host/deps';
import { phoneCallsCheck, voiceDepsOf } from './host/voice-availability';

export { GUIDANCE_PREFIX } from '@marinoscar/hexactra-agent/engine';
export { describeScript } from '@marinoscar/hexactra-browser-agent/page';
export { answerLine, requestHumanSpec, type RequestHumanArgs } from '@marinoscar/hexactra-browser-agent/request-human-spec';
export { pausedFor } from './host/paused-for';
export type { RunMemory, SaveLoginMemory, RunOutcome } from './host/run-memory';

/** The instructions of a run with the browser and the desktop only (no account, no added tool, no usage note): the owner's fixed ask topics. */
export const INSTRUCTIONS = browserInstructions(ASK_TOPICS, { families: browserFamilies });

/**
 * The goal runner: an AI tool loop that drives a browser toward a run's goal, pausing for people through handoffs (E38.5). This service
 * only loads the run and holds it; the work is in three layers beside it: `harness/` (the generic loop, tools, gates and ports),
 * `browser/` (the browser and desktop tools, vision, the site and risk gates) and `host/` (the bindings to the console's services).
 * See `console/docs/runner.md`.
 */
@Injectable()
export class GoalRunnerService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(GoalRunnerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tasks: TasksService,
    private readonly fabric: FabricClient,
    private readonly ai: AiService,
    @Optional() private readonly notifier?: RunNotifier,
    @Optional() private readonly questions?: QuestionsService,
    @Optional() private readonly systemSettings?: SystemSettingsService,
    @Optional() private readonly policies?: PolicyResolver,
    @Optional() private readonly modelCheck?: PolicyModelCheck,
    @Optional() private readonly modelTiers?: ModelTiersService,
    /** Where the masked trace screenshots go (#541); absent without the storage slice, and then none is taken. */
    @Optional() @Inject(RUN_ARTIFACT_STORE) public artifacts?: RunArtifactStore,
    /** The owner's memories (#553): the block the model reads, and the proposals it may make. */
    @Optional() private readonly memoryContext?: MemoryContext,
    @Optional() private readonly proposals?: MemoryProposals,
    /** Saved approvals (#555): the owner's standing answers, matched by the server. Absent: every step asks as before. */
    @Optional() public approvals?: ApprovalRulesService,
    /** The owner's secrets providers (E37.3): absent without the secrets module, and then no run signs in from a saved login. */
    @Optional() public secrets?: RunSecretsService,
    /** The owner's connections (E39.7): absent without the connections module, and then no run is offered a connection tool. */
    @Optional() public connections?: ConnectionCapabilities,
    /** The run's PDF report, for `file_upload` (E39.7). */
    @Optional() public traces?: RunTraceService,
    /** The owner's MCP servers (E39.9): absent without the connections module, and then no MCP tool is offered. */
    @Optional() public mcp?: McpRunService,
    // The Knowledge Graph's gate (E46.5): absent, or off for a run, and no observer is bound.
    @Optional() public kgraph?: KgraphEnabledService,
    @Optional() public kgraphAfterRun?: KgraphAfterRun,
    @Optional() public kgraphStore?: PrismaProcedureStore,
    @Optional() public kgraphSiteFacts?: KgraphSiteFactsService,
    /** Site sign-in routines (E59.1): absent, and no run replays one. */
    @Optional() public kgraphSignIn?: KgraphSignInRoutines,
    /** Web search and web_fetch (E50.7): absent without the web search module, and then no run is offered them. */
    @Optional() public webSearch?: WebSearchService,
    @Optional() public webFetch?: WebFetchService,
    /** The owner's skills (#1008): absent, and no run is offered one. */
    @Optional() public skills?: SkillContext,
    /** The agent file store (E57.12): absent, and no run is offered a file tool. */
    @Optional() public agentFiles?: AgentFilesService,
    /** The agent mode (E62.8): resolved once into the policy snapshot. Absent: every run is Standard. */
    @Optional() public agentModes?: RunAgentModeService,
    /** The decision gate (E62.9): bound only for a run whose snapshot says decision_model or compare. Absent: no run asks one. */
    @Optional() public decisionGate?: DecisionGateService,
    /** The phone (E64.10): absent without the voice module, and then no run is offered `phone_call`. */
    @Optional() voiceSettings?: VoiceSettingsService, @Optional() voiceRegistry?: VoiceProviderRegistry, @Optional() voiceCredentials?: VoiceCredentials, @Optional() calls?: CallsService,
    /** The calls under way, for the run page's Join (E64.12). */
    @Optional() liveCalls?: LiveCalls,
  ) {
    this.voice = voiceDepsOf(voiceSettings, voiceRegistry, voiceCredentials, calls);
    if (this.voice && liveCalls) this.voice.live = liveCalls;
  }

  /** The phone's collaborators (a test sets its own fakes). */
  voice?: RunVoiceDeps;

  /** The MCP capability sentence names calls when the owner can place them (E64.20's port). */
  onModuleInit(): void {
    if (this.voice) bindPhoneCallsCheck(phoneCallsCheck(this.deps()));
  }
  onModuleDestroy(): void {
    if (this.voice) bindPhoneCallsCheck(null);
  }

  /** The wall clock; tests replace it to pass time without waiting. */
  clock: () => number = Date.now;
  /** How a busy page's wait sleeps between checks (E58.9); a timer when absent. Tests replace it with one that moves `clock`. */
  busySleep?: (ms: number) => Promise<void>;

  /** The collaborators the host layer binds, as they are now (a test may replace `artifacts`, `approvals`, `secrets` or `clock`). */
  private deps(): HostDeps {
    return {
      prisma: this.prisma,
      tasks: this.tasks,
      fabric: this.fabric,
      ai: this.ai,
      notifier: this.notifier,
      questions: this.questions,
      systemSettings: this.systemSettings,
      policies: this.policies,
      modelCheck: this.modelCheck,
      modelTiers: this.modelTiers,
      artifacts: this.artifacts,
      memoryContext: this.memoryContext,
      proposals: this.proposals,
      approvals: this.approvals,
      secrets: this.secrets,
      connections: this.connections,
      traces: this.traces,
      mcp: this.mcp,
      kgraph: this.kgraph,
      kgraphAfterRun: this.kgraphAfterRun,
      kgraphStore: this.kgraphStore,
      kgraphSiteFacts: this.kgraphSiteFacts,
      kgraphSignIn: this.kgraphSignIn,
      webSearch: this.webSearch,
      webFetch: this.webFetch,
      skills: this.skills,
      agentFiles: this.agentFiles,
      agentModes: this.agentModes,
      decisionGate: this.decisionGate,
      voice: this.voice,
      clock: () => this.clock(),
      ...(this.busySleep ? { busySleep: this.busySleep } : {}),
      log: this.log,
    };
  }

  /** The run's policy snapshot (#401), taken once at its first advance: see `host/policy-snapshot.ts`. Kept here for the specs that read it. */
  policySnapshot(...args: Parameters<typeof policySnapshot> extends [unknown, ...infer Rest] ? Rest : never): ReturnType<typeof policySnapshot> {
    return policySnapshot(this.deps(), ...args);
  }

  /**
   * Advance a run: start it, resume it after a handoff, or finish it.
   * Returns what the caller (the job) should do next.
   */
  async advance(runId: string, userId: string, orgId: string | null): Promise<RunOutcome> {
    // One OpenTelemetry trace per job (E38.4, runner/agent-trace.ts): a no-op with the telemetry slice off.
    const tr = AgentTrace.start(AGENT.browser, this.tasks.metrics, { [ATTR.runId]: runId });
    try {
      const outcome = await tr.within(() => this.advanceLeased(runId, userId, orgId, tr));
      const final = tr.recording ? await this.prisma.forUser({ userId }).run.findFirst({ where: { id: runId }, select: { status: true, stopReason: true } }) : null;
      tr.end({ outcome, status: final?.status, stopReason: final?.stopReason });
      return outcome;
    } catch (e) {
      tr.end({ error: e });
      throw e;
    }
  }

  private async advanceLeased(runId: string, userId: string, orgId: string | null, tr: AgentTrace): Promise<RunOutcome> {
    // The job holds the run (E38.3): a job that finds another token later stops without touching the run.
    const lease = await RunLease.claim(this.prisma, userId, runId);
    // The owner's Stop (E38.1): one signal for the job, fed by the `run.cancel` event and a poll of the flag, disposed with the job.
    const events = this.tasks.events;
    const owned = this.prisma.forUser({ userId });
    const stop = RunStopSignal.start({
      runId,
      isRequested: async () => (await owned.run.findFirst({ where: { id: runId }, select: { cancelRequested: true } }))?.cancelRequested === true,
      // The owner's Pause (E38.2) rides the same signal.
      isPauseRequested: async () => (await owned.run.findFirst({ where: { id: runId }, select: { pauseRequested: true } }))?.pauseRequested === true,
      ...(events ? { subscribe: (h) => events.subscribe(h) } : {}),
    });
    // The run's video, when its owner switched Record video on (#755): beside the job, never part of it.
    const deps = this.deps();
    const recorder = await RunRecorder.start(deps, fabricRecorderCalls(deps), runId, userId);
    try {
      return await this.advanceRun(runId, userId, orgId, lease, tr, stop);
    } catch (e) {
      // A job that lost the run stops quietly, whatever it tripped on: its error must not fail a run another job now drives.
      if (!(e instanceof LeaseLost) && (await lease.held().catch(() => true))) throw e;
      this.log.warn(`run ${runId}: stopped, another job took over the run`);
      return 'superseded';
    } finally {
      await recorder?.endJob();
      await stop.dispose();
      await lease.release().catch(() => undefined);
    }
  }

  /** Load or resume the run, build its context, ask for what the goal needs first, then run the loop. */
  private async advanceRun(runId: string, userId: string, orgId: string | null, lease: RunLease, tr: AgentTrace, stop: RunStopSignal): Promise<RunOutcome> {
    const deps = this.deps();
    const started = await startRun(deps, runId, userId, orgId, lease, tr, stop);
    if (typeof started === 'string') return started;
    const built = await buildRun(deps, started);
    const { loop, ctx, profile } = built;
    const early = await beforeLoop(ctx);
    if (early) return early;
    // The Knowledge Graph (E46.9): only a reuse-mode task run with a usable procedure replays it; anything else returns null at once.
    const replayed = await maybeReplay(deps, built, started);
    if (replayed) return replayed;
    // Site sign-in routines (E59.1): bound only when the run uses the Knowledge Graph and its owner has one; otherwise nothing changes.
    await bindSignInRoutines(deps, built, started);
    return loop.run(profile as never);
  }
}
