// What the host's bindings need from the NestJS service: its collaborators, as one plain object built for each job.
import type { Logger } from '@nestjs/common';
import type { AiService } from '@marinoscar/platform-api/ai';
import type { SystemSettingsService } from '@marinoscar/platform-api/settings';

import type { CapabilityHub } from '../../connections/capability-hub';
import type { McpRunService } from '../../connections/mcp/mcp-run.service';
import type { AgentFilesService } from '../../agent-files/agent-files.service';
import type { ApprovalRulesService } from '../../approvals/approval-rules.service';
import type { FabricClient } from '../../fabric/fabric.client';
import type { KgraphAfterRun } from '../../kgraph/kgraph-compile.job';
import type { KgraphSignInRoutines } from '../../kgraph/sign-in-routines.service';
import type { KgraphEnabledService } from '../../kgraph/kgraph-enabled.service';
import type { PrismaProcedureStore } from '../../kgraph/prisma-procedure-store';
import type { KgraphSiteFactsService } from '../../kgraph/site-facts.service';
import type { MemoryContext } from '../../memories/memory-context';
import type { MemoryProposals } from '../../memories/memory-proposals.service';
import type { SkillContext } from '../../skills/skill-context';
import type { ModelTiersService } from '../../policies/model-tiers.service';
import type { PolicyModelCheck } from '../../policies/policy-model-check';
import type { PolicyResolver } from '../../policies/policy.resolver';
import type { PrismaService } from '../../prisma/prisma.service';
import type { QuestionsService } from '../../questions/questions.service';
import type { RunSecretsService } from '../../secrets/run-secrets.service';
import type { RunArtifactStore } from '../../tasks/run-delete.service';
import type { RunNotifier } from '../../tasks/run-notifier';
import type { RunTraceService } from '../../tasks/run-trace.service';
import type { TasksService } from '../../tasks/tasks.service';
import type { WebFetchService } from '../../web-search/fetch/web-fetch.service';
import type { WebSearchService } from '../../web-search/web-search.service';
import type { RunAgentModeService } from '../../decision-model/run-agent-mode.service';
import type { DecisionGateBinding } from '../../decision-model/decision-gate.service';
import type { CallsService } from '../../voice/calls/calls.service';
import type { CallSecretsSource } from '../../voice/call-secrets';
import type { LiveCalls } from '../../voice/calls/live-calls';
import type { VoiceCredentials } from '../../voice/voice.auth';
import type { VoiceProviderRegistry } from '../../voice/voice.registry';
import type { VoiceSettingsService } from '../../voice/voice-settings.service';

/** The phone (E64.10): the owner's voice settings, the providers, their keys at the moment of the call, and the writer of a run's calls. */
export interface RunVoiceDeps {
  settings: Pick<VoiceSettingsService, 'system' | 'combinationValid' | 'userSettings' | 'forUser' | 'costPerMinuteOf'>;
  registry: Pick<VoiceProviderRegistry, 'getTelephony' | 'getVoiceModel' | 'getEngine'>;
  credentials: Pick<VoiceCredentials, 'resolve'>;
  calls: Pick<CallsService, 'start' | 'appendTurn' | 'setStatus' | 'addCost' | 'end'>;
  /** Saved values a call may enter on the keypad (E64.11): absent, and a call lists no label (no provider binds a value to a number yet). */
  secrets?: CallSecretsSource;
  /** The calls under way, for the run page's Join (E64.12, `voice-join.ts`). Absent: Join answers `CALL_NOT_LIVE`. */
  live?: Pick<LiveCalls, 'add'>;
}

export interface HostDeps {
  prisma: PrismaService;
  tasks: TasksService;
  fabric: FabricClient;
  ai: AiService;
  notifier?: RunNotifier;
  questions?: QuestionsService;
  systemSettings?: SystemSettingsService;
  policies?: PolicyResolver;
  modelCheck?: PolicyModelCheck;
  modelTiers?: ModelTiersService;
  /** Where the masked trace screenshots go (#541); absent without the storage slice, and then none is taken. */
  artifacts?: RunArtifactStore;
  memoryContext?: MemoryContext;
  proposals?: MemoryProposals;
  /** The owner's skills (#1008): the block and `skill_read`. Absent: no run is offered a skill. */
  skills?: Pick<SkillContext, 'forJob' | 'read' | 'noteRead' | 'failed'>;
  /** Saved approvals (#555): the owner's standing answers, matched by the server. Absent: every step asks. */
  approvals?: ApprovalRulesService;
  /** The owner's secrets providers (E37.3): absent without the secrets module, and then no run signs in from a saved login. */
  secrets?: RunSecretsService;
  /** The owner's connections (E39.7): the provider-neutral mail, calendar and documents of one connection, its file port (E57.19) and its mail attachments as streams (E57.21). Absent without the connections module: then no run is offered a connection tool. */
  connections?: Pick<CapabilityHub, 'mail' | 'calendar' | 'documents' | 'contacts' | 'files' | 'attachments'>;
  /** The owner's MCP servers (E39.9): the tools a run may be offered and calling one. Absent without the connections module. */
  mcp?: Pick<McpRunService, 'toolsFor' | 'call' | 'check' | 'exactSecrets'>;
  /** The run's trace and PDF report (E35): `file_upload` hands the report to a connection. */
  traces?: Pick<RunTraceService, 'exportPdf'>;
  /** The Knowledge Graph's gate (E46): absent, or `off` for the run, and nothing watches its tool calls. */
  kgraph?: Pick<KgraphEnabledService, 'modeFor' | 'systemSettingsOf'> & Partial<Pick<KgraphEnabledService, 'everydayFor' | 'countError'>>;
  /** The Knowledge Graph's store (E46.9): absent, and no run replays a procedure. */
  kgraphStore?: PrismaProcedureStore;
  /** The owner's site facts (E46.31, E46.32): absent, and no run is given site facts or offered `propose_site_fact` and `site_facts`. */
  kgraphSiteFacts?: Pick<KgraphSiteFactsService, 'propose' | 'activeFor' | 'offeredTo' | 'recordOffered' | 'markUsed' | 'afterRun'>;
  /** After a run's final transition (E46.7): enqueues the compile job when the run was captured. Best effort. */
  kgraphAfterRun?: Pick<KgraphAfterRun, 'finished'>;
  /** Site sign-in routines (E59.1): absent, and no run replays one. */
  kgraphSignIn?: Pick<KgraphSignInRoutines, 'usesRoutines' | 'active' | 'recordReplay'>;
  /** Web search (E50.5, E50.7): who answers for the owner, and the port of a run. Absent without the module: no run is offered web search. */
  webSearch?: Pick<WebSearchService, 'system' | 'userSettings' | 'candidates' | 'costOf' | 'forUser'>;
  /** `web_fetch` on the console server (E50.6): the port of a run. Absent: no run is offered `web_fetch`. */
  webFetch?: Pick<WebFetchService, 'forRun'>;
  /** The agent file store (E57.2, E57.12): what the file tools list, describe and delete, and where a download is stored. Absent: no run is offered a file tool. */
  agentFiles?: Pick<AgentFilesService, 'available' | 'create' | 'write' | 'get' | 'open' | 'list' | 'usage' | 'remove' | 'settings'>;
  /**
   * The agent mode (E62.8): resolved once into the policy snapshot. Absent: every run is Standard and its snapshot is as before.
   * `asksEveryCommit` (E62.12): whether the run is the second run of a paired comparison, read from `dm_comparisons` only.
   */
  agentModes?: Pick<RunAgentModeService, 'forRunStart'> & Partial<Pick<RunAgentModeService, 'asksEveryCommit' | 'forBenchmarkTrial'>>;
  /** The decision gate (E62.9): bound through `decisionGateFor` only for a run whose snapshot says decision_model. Absent: never. */
  decisionGate?: DecisionGateBinding;
  /** The phone (E64.10, `voice-availability.ts`, `voice-port.ts`). Absent without the voice module: no run is offered `phone_call`. */
  voice?: RunVoiceDeps;
  /** The wall clock; tests replace it to pass time without waiting. */
  clock: () => number;
  /** How a busy page's wait sleeps (E58.9); a timer when absent. Tests pass one that moves the clock. */
  busySleep?: (ms: number) => Promise<void>;
  log: Logger;
}
