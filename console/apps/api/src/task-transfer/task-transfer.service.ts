import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { registerErrorCode } from '@marinoscar/platform-api/core';
import type { z } from 'zod';

import { DeliveriesService } from '../deliveries/deliveries.service';
import { builtinPolicy } from '../policies/builtin-policies';
import { PrismaService } from '../prisma/prisma.service';
import { readOutputs } from '../tasks/task-outputs.schemas';
import { readParameters, type TaskParameter } from '../tasks/task-params.schemas';
import { createTaskSchema } from '../tasks/tasks.schemas';
import { TasksService } from '../tasks/tasks.service';
import { importedName, TASK_FILE_FORMAT, TASK_FILE_FORMAT_VERSION, taskFileSchema, type FileConnection, type FilePolicy, type TaskFile, type TaskFileTask, type WrittenTaskFile } from './task-file';

registerErrorCode({ code: 'TASK_FILE_INVALID', status: 400, description: 'The file is not a task file this console can read: `details.path` names the field that is wrong. Nothing was created.' });
registerErrorCode({ code: 'TASK_FILE_VERSION', status: 400, description: 'The task file was written by a newer console (its `formatVersion` is higher than this one reads). Nothing was created.' });

/** What an import says about what came in and what needs the owner. */
export interface ImportNote {
  /** `schedules_off`, `deliveries_off`, `policy_missing`, `memory_missing`, `account_missing`, `delivery_skipped`, `webhook_secret`, `renamed`. */
  code: string;
  message: string;
}

export interface ImportedDelivery {
  id: string;
  kind: string;
  /** `webhook` only: the new signing secret, shown once (the file never carries one). */
  signingSecret: string | null;
}

export interface ImportResult {
  taskId: string;
  name: string;
  notes: ImportNote[];
  deliveries: ImportedDelivery[];
}

type Account = { id: string; provider: string; label: string };

/**
 * A task as a JSON file and back (#1257).
 *
 * **Export** writes the task's own settings: name, goal, parameters (a saved value as a value, a memory by its label, an identity field
 * by its name), outputs, allowed sites, run settings, the policy (a built-in by its ref, an own policy by its name), schedules and
 * deliveries (an account by provider and label). Never a secret, a sensitive value, a token, a webhook's signing secret or an id of this
 * console (task, run, host, schedule, delivery, connection, memory).
 *
 * **Import** always creates a new task: the same checks as the task form (`createTaskSchema`, `TasksService.createTask`), a taken name
 * gets " (imported)", and schedules and deliveries arrive switched OFF, so nothing runs or sends until the owner turns them on. An account,
 * a memory or an own policy is matched by name among the owner's own; one that is not found is left out and named in the notes.
 */
@Injectable()
export class TaskTransferService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tasks: TasksService,
    @Optional() private readonly deliveries?: DeliveriesService,
  ) {}

  private db(userId: string) {
    return this.prisma.forUser({ userId });
  }

  // ---- Export ----

  async exportTask(userId: string, taskId: string): Promise<WrittenTaskFile> {
    const db = this.db(userId);
    const task = await db.task.findFirst({ where: { id: taskId } });
    if (!task) throw new NotFoundException({ code: 'TASK_NOT_FOUND', message: 'Task not found' });
    const [schedules, deliveries, accounts, memories, policies] = await Promise.all([
      db.taskSchedule.findMany({ where: { taskId }, orderBy: { createdAt: 'asc' } }),
      this.deliveries ? db.taskDelivery.findMany({ where: { taskId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] }) : Promise.resolve([]),
      db.connection.findMany({ select: { id: true, provider: true, label: true } }),
      db.memory.findMany({ select: { id: true, label: true } }),
      db.agentPolicy.findMany({ select: { id: true, name: true } }),
    ]);
    const accountOf = new Map(accounts.map((a) => [a.id, { provider: String(a.provider), label: a.label }]));
    const memoryLabel = new Map(memories.map((m) => [m.id, m.label]));
    const policyName = new Map(policies.map((p) => [p.id, p.name]));
    const policy = (ref: string | null): FilePolicy | null => {
      if (!ref) return null;
      if (ref.startsWith('builtin:')) return { builtin: ref };
      const name = policyName.get(ref);
      return name ? { name } : null;
    };

    return {
      format: TASK_FILE_FORMAT,
      formatVersion: TASK_FILE_FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      task: {
        name: task.name,
        goal: task.goal,
        profile: task.profile,
        hostFallback: task.hostFallback,
        allowedDomains: task.allowedDomains,
        confirmRiskyActions: task.confirmRiskyActions,
        useSavedCards: task.useSavedCards,
        unattendedPayments: task.unattendedPayments as TaskFileTask['unattendedPayments'],
        needsBrowser: task.needsBrowser as TaskFileTask['needsBrowser'],
        planning: task.planning as TaskFileTask['planning'],
        recordVideo: task.recordVideo,
        // E64.16: only when set (an older console still reads the file); `phoneInstructions` is never exported.
        ...(task.recordCalls ? { recordCalls: true } : {}),
        ...(task.allowedNumbers.length ? { allowedNumbers: [...task.allowedNumbers] } : {}),
        policy: policy(task.policyRef),
        parameters: readParameters(task.parameters).map((p) => exportParameter(p, memoryLabel)),
        outputs: readOutputs(task.outputs).map((o) => ({ ...o })) as TaskFileTask['outputs'],
        schedules: schedules.map((s) => ({
          cron: s.cron,
          timezone: s.timezone,
          concurrency: s.concurrency,
          policy: policy(s.policyRef),
          inputs: (s.inputs as Record<string, string | number> | null) ?? null,
        })),
        deliveries: deliveries.map((d) => ({ kind: d.kind as TaskFileTask['deliveries'][number]['kind'], when: d.when as TaskFileTask['deliveries'][number]['when'], config: exportConfig(d.config, accountOf) })),
      },
    };
  }

  // ---- Import ----

  /** Reads a file: its version first (a newer one is refused with its own code), then every field. Nothing is written. */
  parse(raw: unknown): TaskFile {
    const version = (raw as { formatVersion?: unknown } | null)?.formatVersion;
    if (typeof version === 'number' && version > TASK_FILE_FORMAT_VERSION) {
      throw new BadRequestException({ code: 'TASK_FILE_VERSION', message: `This task file is format version ${version}; this console reads up to version ${TASK_FILE_FORMAT_VERSION}. Update the console, or export the task again from a console of this version.` });
    }
    const parsed = taskFileSchema.safeParse(raw);
    if (!parsed.success) throw fileError(parsed.error);
    return parsed.data;
  }

  async importTask(userId: string, raw: unknown, request?: Parameters<TasksService['createTask']>[2]): Promise<ImportResult> {
    const file = this.parse(raw);
    const t = file.task;
    const db = this.db(userId);
    const notes: ImportNote[] = [];
    const [names, accounts, memories, policies] = await Promise.all([
      db.task.findMany({ select: { name: true } }),
      db.connection.findMany({ where: { status: { not: 'revoked' } }, select: { id: true, provider: true, label: true } }),
      db.memory.findMany({ where: { status: 'active' }, select: { id: true, label: true } }),
      db.agentPolicy.findMany({ select: { id: true, name: true } }),
    ]);

    const name = importedName(t.name, new Set(names.map((n) => n.name)));
    if (name !== t.name) notes.push({ code: 'renamed', message: `A task named "${t.name}" already exists: this one is "${name}".` });

    const policyRef = (p: FilePolicy | null, where: string): string | null => {
      if (!p) return null;
      if ('builtin' in p) {
        if (builtinPolicy(p.builtin)) return p.builtin;
        notes.push({ code: 'policy_missing', message: `${where} used the built-in policy ${p.builtin}, which this console does not have: it follows your default policy.` });
        return null;
      }
      const own = policies.find((x) => x.name === p.name);
      if (own) return own.id;
      notes.push({ code: 'policy_missing', message: `${where} used your policy "${p.name}", which is not here: it follows your default policy.` });
      return null;
    };

    const parameters = t.parameters.map((p) => {
      const { default: d, ...rest } = p;
      if (!d) return rest;
      if ('memory' in d) {
        const memory = memories.find((m) => m.label === d.memory.label);
        if (memory) return { ...rest, default: { memory: { id: memory.id, attribute: d.memory.attribute } } };
        notes.push({ code: 'memory_missing', message: `The saved value of "${p.label ?? p.key}" came from your memory "${d.memory.label}", which is not here: it has no saved value.` });
        return rest;
      }
      return { ...rest, default: d };
    });

    const body = createTaskSchema.safeParse({
      name,
      goal: t.goal,
      profile: t.profile,
      hostId: null,
      hostFallback: t.hostFallback,
      allowedDomains: t.allowedDomains,
      confirmRiskyActions: t.confirmRiskyActions,
      useSavedCards: t.useSavedCards,
      unattendedPayments: t.unattendedPayments,
      needsBrowser: t.needsBrowser,
      planning: t.planning,
      recordVideo: t.recordVideo,
      recordCalls: t.recordCalls,
      allowedNumbers: t.allowedNumbers,
      policyId: policyRef(t.policy, 'The task'),
      parameters,
      outputs: t.outputs,
      // Off: nothing runs until the owner turns a schedule on.
      schedules: t.schedules.map((s, i) => ({ cron: s.cron, timezone: s.timezone, enabled: false, concurrency: s.concurrency, policyId: policyRef(s.policy, `Schedule ${i + 1}`), inputs: s.inputs })),
    });
    if (!body.success) throw fileError(body.error, 'task');
    const task = await this.tasks.createTask(userId, body.data, request);
    if (t.schedules.length) notes.push({ code: 'schedules_off', message: `${t.schedules.length === 1 ? 'Its schedule is' : `Its ${t.schedules.length} schedules are`} off: turn ${t.schedules.length === 1 ? 'it' : 'them'} on when you are ready.` });

    const imported: ImportedDelivery[] = [];
    if (t.deliveries.length && !this.deliveries) {
      notes.push({ code: 'delivery_skipped', message: 'Deliveries are not available on this console: they were left out.' });
    } else if (this.deliveries) {
      for (const [i, d] of t.deliveries.entries()) {
        const config = importConfig(d.kind, d.config, accounts.map((a) => ({ id: a.id, provider: String(a.provider), label: a.label })));
        if (config.note) notes.push({ code: config.skip ? 'delivery_skipped' : 'account_missing', message: `Delivery ${i + 1} (${d.kind}): ${config.note}` });
        if (config.skip) continue;
        try {
          const { view, signingSecret } = await this.deliveries.create(userId, task.id, { kind: d.kind, config: config.config, enabled: false, when: d.when, position: i });
          imported.push({ id: view.id, kind: d.kind, signingSecret });
          if (signingSecret) notes.push({ code: 'webhook_secret', message: `Delivery ${i + 1} (webhook) has a new signing secret: give it to the receiver before you turn it on.` });
        } catch (e) {
          const message = e instanceof Error ? e.message : 'it could not be created';
          notes.push({ code: 'delivery_skipped', message: `Delivery ${i + 1} (${d.kind}) was left out: ${message}` });
        }
      }
      if (imported.length) notes.push({ code: 'deliveries_off', message: `${imported.length === 1 ? 'Its delivery is' : `Its ${imported.length} deliveries are`} off: check ${imported.length === 1 ? 'it' : 'them'} and turn ${imported.length === 1 ? 'it' : 'them'} on.` });
    }

    return { taskId: task.id, name, notes, deliveries: imported };
  }
}

// ---- Pure helpers ----

function exportParameter(p: TaskParameter, memoryLabel: ReadonlyMap<string, string>): TaskFileTask['parameters'][number] {
  const { default: d, ...rest } = p as TaskParameter & { default?: Record<string, unknown> };
  const out = { ...rest } as TaskFileTask['parameters'][number];
  // A sensitive parameter never has a saved value; a memory is named by its label, never its id.
  if (!d || p.sensitive) return out;
  if ('value' in d && typeof d.value === 'string') return { ...out, default: { value: d.value } };
  if ('memory' in d) {
    const m = d.memory as { id?: string; attribute?: string };
    const label = m.id ? memoryLabel.get(m.id) : undefined;
    return label && m.attribute ? { ...out, default: { memory: { label, attribute: m.attribute } } } : out;
  }
  if ('identity' in d) return { ...out, default: d as { identity: { field: string } } };
  return out;
}

/** A delivery's settings with each account id replaced by `{ connection: { provider, label } }`. */
export function exportConfig(raw: unknown, accountOf: ReadonlyMap<string, FileConnection>): Record<string, unknown> {
  const config = { ...((raw as Record<string, unknown>) ?? {}) };
  const named = (id: unknown) => (typeof id === 'string' ? accountOf.get(id) ?? null : null);
  if (config.via && typeof config.via === 'object' && 'connectionId' in (config.via as object)) {
    config.via = { connection: named((config.via as { connectionId: unknown }).connectionId) };
  }
  if ('connectionId' in config) {
    config.connection = named(config.connectionId);
    delete config.connectionId;
  }
  if (config.target && typeof config.target === 'object' && 'connectionId' in (config.target as object)) {
    const { connectionId, ...target } = config.target as { connectionId: unknown };
    config.target = { ...target, connection: named(connectionId) };
  }
  return config;
}

/** A file's delivery settings with each named account resolved to one of the owner's, or a fallback, or a reason to leave it out. */
export function importConfig(kind: string, raw: Record<string, unknown>, accounts: readonly Account[]): { config: Record<string, unknown>; note?: string; skip?: boolean } {
  const config = { ...raw };
  const find = (c: unknown): Account | undefined => {
    const n = c as FileConnection | null;
    return n && typeof n === 'object' ? accounts.find((a) => a.provider === n.provider && a.label === n.label) : undefined;
  };
  const describe = (c: unknown) => {
    const n = c as FileConnection | null;
    return n && typeof n === 'object' ? `the ${n.provider} account "${n.label}"` : 'an account';
  };
  if (kind === 'email' && config.via && typeof config.via === 'object') {
    const c = (config.via as { connection?: unknown }).connection;
    const account = find(c);
    if (account) return { config: { ...config, via: { connectionId: account.id } } };
    return { config: { ...config, via: 'console' }, note: `${describe(c)} is not connected here: it sends from the console's own email until you choose an account.` };
  }
  if (kind === 'sheet_row') {
    const account = find(config.connection);
    const { connection, ...rest } = config;
    if (account) return { config: { ...rest, connectionId: account.id } };
    return { config: rest, skip: true, note: `left out: ${describe(connection)} is not connected here.` };
  }
  if (kind === 'folder' && config.target && typeof config.target === 'object') {
    const { connection, ...target } = config.target as { connection?: unknown };
    const account = find(connection);
    if (account) return { config: { ...config, target: { ...target, connectionId: account.id } } };
    return { config, skip: true, note: `left out: ${describe(connection)} is not connected here.` };
  }
  return { config };
}

/** A zod error as a 400 that names the first wrong field. */
function fileError(error: z.ZodError, prefix = 'task'): BadRequestException {
  const issue = error.issues[0];
  const path = issue ? issue.path.join('.') : '';
  const where = path ? (path.startsWith('task') || path.startsWith('format') ? path : `${prefix}.${path}`) : 'file';
  return new BadRequestException({ code: 'TASK_FILE_INVALID', message: `This task file cannot be imported: ${where}: ${issue?.message ?? 'invalid'}. Nothing was created.`, details: { path: where } });
}
