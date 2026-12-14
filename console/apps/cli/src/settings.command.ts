import type { Command } from 'commander';
import type { CliCommandRegistration } from '@marinoscar/platform-cli/core';

import { consoleApi } from './console-api.js';
import { resolvePolicyId } from './policies.js';

/** `GET|PUT /api/me/decision-model` (E62.15, #1412). */
export interface DecisionModelMeView {
  adminEnabled: boolean;
  available: boolean;
  enabled: boolean;
  defaultMode: 'standard' | 'decision_model' | 'compare';
}
/** `GET|PUT /api/admin/decision-model`. */
export interface DecisionModelAdminView {
  enabled: boolean;
  backend: string;
  model: string;
  keyPresent: boolean;
  /** E62.6: whether the backend has every setting it needs (absent from an older server). */
  configured?: boolean;
  backends: { id: string; label: string; models: { id: string; label: string }[]; defaultModel: string; keyProvider: string; keySource?: 'ai_provider' | 'service_credential' }[];
}
/** `POST /api/admin/decision-model/test`: a code and the latency only. */
export interface DecisionModelTestView {
  ok: boolean;
  code: string;
  latencyMs: number;
  backend: string;
  model: string;
}

export const DEFAULT_MODES = ['standard', 'decision_model', 'compare'] as const;

/** What a run takes without an override, and where it comes from (`policy`: the policy's setting, E62.16). */
export interface EffectiveAgentMode {
  mode: 'standard' | 'decision_model' | 'compare';
  source: 'policy' | 'user' | 'forced_standard';
  reason?: string;
}

/** `GET|PUT /api/agent-policies/{id}/decision-model` (E62.16, #1452): your setting for a policy, built-ins included. */
export interface PolicyAgentModeView {
  policyId: string;
  policyName: string;
  agentMode: 'default' | 'standard' | 'decision_model' | 'compare';
  effective: EffectiveAgentMode;
}

/** `GET|PUT /api/tasks/{id}/decision-model` (E62.8; E62.16: no agent mode of its own, the policy's decides). */
export interface TaskAgentModeView {
  taskId: string;
  safeToRunTwice: boolean;
  policy: { id: string; name: string };
  effective: EffectiveAgentMode;
}

/** The policy toggle's words (the web's): `default` Use my default, `on` the decision model, `off` today's agent, and `compare`. */
export const POLICY_MODE_WORDS: Record<string, PolicyAgentModeView['agentMode']> = { default: 'default', on: 'decision_model', off: 'standard', compare: 'compare', decision_model: 'decision_model', standard: 'standard' };

/** `--mode` of `settings decision-model policy`: default, on, off or compare (or the stored names). */
export function parsePolicyMode(value: string): PolicyAgentModeView['agentMode'] {
  const mode = POLICY_MODE_WORDS[value.trim().toLowerCase()];
  if (!mode) throw new Error('--mode takes default, on, off or compare');
  return mode;
}

/** `--agent-mode` of `tasks run` and `runs start` (this run only): standard, decision_model or compare. Absent: undefined. */
export function parseAgentMode(value: string | undefined): (typeof DEFAULT_MODES)[number] | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (!(DEFAULT_MODES as readonly string[]).includes(v)) throw new Error(`--agent-mode must be one of ${DEFAULT_MODES.join(', ')}`);
  return v as (typeof DEFAULT_MODES)[number];
}

/** Where the effective mode comes from, in words; `policy` names the policy. */
export function sourceText(e: EffectiveAgentMode, policyName: string): string {
  if (e.source === 'policy') return `from the ${policyName} policy`;
  if (e.source === 'user') return 'from your settings';
  return e.reason === 'no_key' ? 'forced: the decision model has no key' : 'forced: the decision model is off';
}

export function policyModeText(p: PolicyAgentModeView): string {
  const setting = { default: 'Use my default', decision_model: 'On (decision model)', standard: "Off (today's agent)", compare: "Compare with today's agent" }[p.agentMode];
  return [`policy    ${p.policyName} (${p.policyId})`, `setting   ${setting}`, `runs      ${p.effective.mode} (${sourceText(p.effective, p.policyName)})`].join('\n');
}

export function taskModeText(t: TaskAgentModeView): string {
  return [`policy             ${t.policy.name}`, `next run           ${t.effective.mode} (${sourceText(t.effective, t.policy.name)})`, `safe to run twice  ${onOff(t.safeToRunTwice)}`].join('\n');
}

const out = (s: string): void => {
  process.stdout.write(`${s}\n`);
};
const onOff = (b: boolean) => (b ? 'on' : 'off');

/** `on` or `off` to a boolean; anything else is an error. */
export function parseOnOff(value: string, flag: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === 'on') return true;
  if (v === 'off') return false;
  throw new Error(`${flag} takes on or off`);
}

export function meText(s: DecisionModelMeView): string {
  const lines = [`administrator  ${onOff(s.adminEnabled)}`, `you            ${onOff(s.enabled)}`, `default        ${s.defaultMode}`];
  if (!s.adminEnabled) lines.push('Decision model off: turned off by your administrator. Every run is Standard; your choices are kept.');
  else if (!s.available) lines.push('Decision model not ready: the backend has no key. Every run is Standard.');
  else if (!s.enabled) lines.push('Decision model available: run `hexactra settings decision-model set --enabled on` to use it.');
  else lines.push(`Decision model on: a run whose policy is set to "Use my default" runs as ${s.defaultMode}.`);
  return lines.join('\n');
}

export function adminText(s: DecisionModelAdminView): string {
  const backend = s.backends.find((b) => b.id === s.backend);
  const model = backend?.models.find((m) => m.id === s.model);
  // A Jev-format backend's key is a service credential set on the console's Decision model page (E62.6).
  const noKey = backend?.keySource === 'service_credential' ? `none: add the ${backend.label} key in Administration → Settings → Decision model` : `none: add an organization ${backend?.keyProvider ?? ''} key in Administration → Setup → Organization AI keys`;
  const lines = [`enabled  ${onOff(s.enabled)}`, `backend  ${backend?.label ?? s.backend} (${s.backend})`, `model    ${model?.label ?? s.model} (${s.model})`, `key      ${s.keyPresent ? 'set' : noKey}`];
  if (s.configured === false) lines.push('settings missing: add the Cloudflare account id or the service address in Administration → Settings → Decision model');
  return lines.join('\n');
}

export function testText(t: DecisionModelTestView): string {
  return `${t.ok ? 'pass' : 'fail'}  ${t.code}  ${t.latencyMs} ms  (${t.backend} ${t.model})`;
}

/** `hexactra settings …`: the console's settings that have a command. Today the decision model's (E62.15). */
export const settingsCommand: CliCommandRegistration = (program: Command) => {
  const settings = program.command('settings').description('Console settings: the decision model');
  const dm = settings
    .command('decision-model')
    .description("Decision model settings (experimental): yours, and the deployment's for administrators");
  dm.command('show')
    .description('Your decision model settings: your switch and your default way of running')
    .option('--json', 'print JSON')
    .action(async (o: { json?: boolean }) => {
      const s = await consoleApi().get<DecisionModelMeView>('/me/decision-model');
      out(o.json ? JSON.stringify(s, null, 2) : meText(s));
    });
  dm.command('set')
    .description('Change your decision model settings; the options not given keep their value')
    .option('--enabled <on|off>', 'use the decision model for your runs')
    .option('--default-mode <mode>', `your default way of running: ${DEFAULT_MODES.join(', ')}`)
    .option('--json', 'print JSON')
    .action(async (o: { enabled?: string; defaultMode?: string; json?: boolean }) => {
      const body: Partial<Pick<DecisionModelMeView, 'enabled' | 'defaultMode'>> = {};
      if (o.enabled !== undefined) body.enabled = parseOnOff(o.enabled, '--enabled');
      if (o.defaultMode !== undefined) {
        if (!(DEFAULT_MODES as readonly string[]).includes(o.defaultMode)) throw new Error(`--default-mode must be one of ${DEFAULT_MODES.join(', ')}`);
        body.defaultMode = o.defaultMode as DecisionModelMeView['defaultMode'];
      }
      if (!Object.keys(body).length) throw new Error('Give --enabled <on|off>, --default-mode <mode> or both.');
      const s = await consoleApi().put<DecisionModelMeView>('/me/decision-model', body);
      out(o.json ? JSON.stringify(s, null, 2) : meText(s));
    });
  dm.command('policy <policy>')
    .description("Your agent mode for a policy (built-in or your own; by id, key, id prefix or name): Use my default, on, off or compare. A run's mode follows its policy's. With no option, shows it")
    .option('--mode <mode>', 'default (use my default), on (decision model), off (today\'s agent) or compare')
    .option('--json', 'print JSON')
    .action(async (ref: string, o: { mode?: string; json?: boolean }) => {
      const body = o.mode !== undefined ? { agentMode: parsePolicyMode(o.mode) } : null;
      const path = `/agent-policies/${await resolvePolicyId(ref)}/decision-model`;
      const p = body ? await consoleApi().put<PolicyAgentModeView>(path, body) : await consoleApi().get<PolicyAgentModeView>(path);
      out(o.json ? JSON.stringify(p, null, 2) : policyModeText(p));
    });
  dm.command('task <task>')
    .description("A task's decision model settings (by id, id prefix or name): Safe to run twice, and what its next run takes from its policy. With no option, shows them")
    .option('--safe-to-run-twice <on|off>', 'this task can run twice back to back (a paired comparison needs it)')
    .option('--json', 'print JSON')
    .action(async (ref: string, o: { safeToRunTwice?: string; json?: boolean }) => {
      const tasks = await consoleApi().get<{ id: string; name: string }[]>('/tasks');
      const matches = tasks.filter((t) => t.id === ref || t.id.startsWith(ref) || t.name === ref);
      if (matches.length !== 1) throw new Error(matches.length ? `"${ref}" matches several tasks; use the id` : `No task matches "${ref}"`);
      const body: { safeToRunTwice?: boolean } = {};
      if (o.safeToRunTwice !== undefined) body.safeToRunTwice = parseOnOff(o.safeToRunTwice, '--safe-to-run-twice');
      const path = `/tasks/${matches[0]!.id}/decision-model`;
      const t = Object.keys(body).length ? await consoleApi().put<TaskAgentModeView>(path, body) : await consoleApi().get<TaskAgentModeView>(path);
      out(o.json ? JSON.stringify(t, null, 2) : taskModeText(t));
    });
  dm.command('admin')
    .description("The deployment's decision model settings (administrators): the switch, the backend and its model. With no option, shows them")
    .option('--enabled <on|off>', 'allow the decision model on this deployment (needs a key for the backend to turn on)')
    .option('--backend <id>', 'a backend this console has (openai: OpenAI Decisions)')
    .option('--model <id>', "one of the backend's models")
    .option('--json', 'print JSON')
    .action(async (o: { enabled?: string; backend?: string; model?: string; json?: boolean }) => {
      const body: Partial<Pick<DecisionModelAdminView, 'enabled' | 'backend' | 'model'>> = {};
      if (o.enabled !== undefined) body.enabled = parseOnOff(o.enabled, '--enabled');
      if (o.backend !== undefined) body.backend = o.backend;
      if (o.model !== undefined) body.model = o.model;
      const s = Object.keys(body).length ? await consoleApi().put<DecisionModelAdminView>('/admin/decision-model', body) : await consoleApi().get<DecisionModelAdminView>('/admin/decision-model');
      out(o.json ? JSON.stringify(s, null, 2) : adminText(s));
    });
  dm.command('test')
    .description('Send one made-up question to the decision backend (administrators): pass or fail, a code and the latency')
    .option('--backend <id>', 'the backend to test (the saved one by default)')
    .option('--model <id>', 'the model to test (the saved one by default)')
    .option('--json', 'print JSON')
    .action(async (o: { backend?: string; model?: string; json?: boolean }) => {
      const body: { backend?: string; model?: string } = {};
      if (o.backend) body.backend = o.backend;
      if (o.model) body.model = o.model;
      const t = await consoleApi().post<DecisionModelTestView>('/admin/decision-model/test', body);
      out(o.json ? JSON.stringify(t, null, 2) : testText(t));
    });
};
