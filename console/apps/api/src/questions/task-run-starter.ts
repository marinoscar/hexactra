import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { JobsService } from '@marinoscar/platform-api/jobs';
import { Prisma, type Question, type Task } from '@prisma/client';

import { fileHttpError } from '../agent-files/agent-files.http';
import { GivenFilesService, withGivenFiles, type GivenFile } from '../agent-files/given-files';
import { PrismaService } from '../prisma/prisma.service';
import { enqueueGoalRun, type GoalRunReason } from '../runner/goal-run.enqueue';
import { enqueueRunTitle } from '../run-titles/run-title.enqueue';
import { answerSummary } from '../runner/trace';
import { maskSensitive } from '../tasks/mask';
import { RunNotifier } from '../tasks/run-notifier';
import { TaskSchedulesService } from '../tasks/task-schedules.service';
import { TasksService } from '../tasks/tasks.service';
import { MEMORY_VALUE_RESOLVER, checkValues, formFields, keyInputs, renderRunGoal, resolveInputs, type FormField, type MemoryValueResolver } from '../tasks/task-params';
import { outputsSpecOf } from '../tasks/task-outputs';
import { readParameters, readRunInputs, type InputSource, type RunInputs, type TaskParameter } from '../tasks/task-params.schemas';
import { recordRequestInChat } from './chat-request-record';
import { QuestionEvents } from './question-events';
import { QUESTION_TIMEOUT } from './questions.contract';

/** Why a run waiting for its values ended (#552). */
export const VALUES_NOT_PROVIDED = 'The values were not provided.';

/** How long the form of a task run's missing values stays open: the longest a question may (24 h). */
export const FORM_TIMEOUT_MS = QUESTION_TIMEOUT.maxMs;

/** Who starts the run. */
export interface StartActor {
  id: string;
  activeOrgId?: string | null;
}

export interface StartTaskRunOptions {
  /** Values the caller gave, by key or display name (`POST /tasks/:id/runs`, MCP `task_run`, chat `run_task`, the CLI). */
  inputs?: Record<string, string | number> | null;
  /** A schedule's (or a mail trigger's) preset values, by key. */
  presets?: Record<string, string> | null;
  /** Where the presets came from, as the run records it (default `schedule`). */
  presetSource?: InputSource;
  /** The run's columns besides the task's (trigger, origin, client, policy, conversation). */
  data: Omit<Prisma.RunUncheckedCreateInput, 'userId' | 'taskId' | 'goal' | 'profile' | 'hostId' | 'hostFallback' | 'inputs' | 'status' | 'recordVideo' | 'recordCalls'>;
  /** The owner's own choice for this run (`POST /tasks/:id/runs` `record`): record a video or not, instead of the task's `recordVideo` (#755). */
  record?: boolean;
  /** The owner's own choice for this run (`POST /tasks/:id/runs` `recordCalls`): record call audio or not, instead of the task's `recordCalls` (E64.16). */
  recordCalls?: boolean;
  /**
   * Files of the owner's agent storage to give the run (E57.6): ids or handles, each the owner's own, `ready` and not expired, or the
   * start is refused and nothing is written. A `file` parameter's value needs no entry here: it is given by being the value.
   */
  fileIds?: readonly string[] | null;
  /** Files already checked by the caller (a chat's attached files), given like `fileIds`. */
  files?: readonly GivenFile[];
  /**
   * The machine and profile instead of the task's (E62.12, a paired comparison): the second run of a pair runs where the first did.
   * Absent: the task's `profile`, `hostId` and `hostFallback`, as always.
   */
  pin?: { profile: string; hostId: string | null; hostFallback: boolean };
  /** Why the run job is queued. */
  reason: GoalRunReason;
  /** The owner's time zone (today and tomorrow); defaults to their profile zone. */
  timeZone?: string | null;
  /**
   * Lines the run's trace opens with, as `note` steps (action `preflight`), written with the run before its job is queued: a
   * schedule's pre-flight problems (E59.3). Never read by the agent's model; nothing about the run changes.
   */
  notes?: readonly string[];
}

export interface StartedTaskRun<R> {
  run: R;
  /** The run waits for its missing values: the `form` question that asks for them. */
  formQuestionId: string | null;
}

/**
 * Starting a saved task (E36.6, #552): its parameters are resolved from the
 * caller's inputs, a schedule's presets, the defaults and the owner's memories.
 * With every required value known, the goal is filled in and the run queued.
 * Otherwise the run waits (`waiting_human`) on ONE `form` question for every
 * missing value, with no browser session and no model call until it is
 * answered; the answer is checked with the parameter rules, fills the goal and
 * queues the run. A sensitive parameter is never part of either: the runner
 * asks for it as a secret once the browser is open.
 */
@Injectable()
export class TaskRunStarter {
  private readonly log = new Logger(TaskRunStarter.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly events: QuestionEvents,
    private readonly tasks: TasksService,
    private readonly taskSchedules: TaskSchedulesService,
    @Optional() private readonly notifier?: RunNotifier,
    @Optional() @Inject(MEMORY_VALUE_RESOLVER) private readonly memories?: MemoryValueResolver,
    /** Agent files (E57.6): checks a `file` parameter's value and `fileIds`. Absent: a file cannot be given (409 `FILES_OFF`). */
    @Optional() private readonly given?: GivenFilesService,
  ) {}

  /**
   * The values of the `file` parameters (E57.6) checked against the owner's agent storage: each names a file of the caller's that is
   * `ready` and not expired (404 `FILE_NOT_FOUND`, 410 `FILE_EXPIRED`, 409 `FILE_NOT_READY`, 409 `FILES_OFF`). The value becomes the
   * file's handle, which is what the goal shows. A value is data: it names a file and changes nothing else about the run.
   */
  private async fileValues(userId: string, params: readonly TaskParameter[], values: Record<string, string>): Promise<{ values: Record<string, string>; files: GivenFile[] }> {
    const fileParams = params.filter((p) => p.type === 'file' && values[p.key] !== undefined);
    if (fileParams.length === 0) return { values, files: [] };
    if (!this.given) throw fileHttpError('FILES_OFF');
    const out = { ...values };
    const files: GivenFile[] = [];
    for (const p of fileParams) {
      const file = await this.given.one(userId, values[p.key]!);
      out[p.key] = file.handle;
      files.push(file);
    }
    return { values: out, files };
  }

  /** `fileIds` checked like a `file` parameter's value. */
  private async givenFiles(userId: string, refs: readonly string[] | null | undefined): Promise<GivenFile[]> {
    if (!refs?.length) return [];
    if (!this.given) throw fileHttpError('FILES_OFF');
    return this.given.resolve(userId, refs);
  }

  private async zone(userId: string, given?: string | null): Promise<string> {
    if (given) return given;
    return (await this.taskSchedules.defaultTimezone(userId).catch(() => ({ timezone: 'UTC' }))).timezone;
  }

  /** Check a caller's inputs against a task (400 `UNKNOWN_INPUT`, `SENSITIVE_INPUT`, `INVALID_INPUT`) without starting anything. */
  async checkInputs(userId: string, task: Pick<Task, 'parameters'>, inputs: Record<string, string | number> | null | undefined, timeZone?: string | null): Promise<Record<string, string>> {
    const params = readParameters(task.parameters);
    const keyed = keyInputs(params, inputs);
    return (await this.fileValues(userId, params, checkValues(params, keyed, { timeZone: await this.zone(userId, timeZone) }))).values;
  }

  /**
   * One row of a batch (E51.1), checked and resolved exactly as `start` would (defaults, memories), without writing anything:
   * the checked values by key, the labels still missing, and a fingerprint of the resolved values (two equal rows are a duplicate).
   */
  async resolveRow(userId: string, task: Pick<Task, 'parameters'>, inputs: Record<string, string | number> | null | undefined, timeZone?: string | null): Promise<{ given: Record<string, string>; missing: string[]; fingerprint: string }> {
    const params = readParameters(task.parameters);
    const tz = await this.zone(userId, timeZone);
    const given = (await this.fileValues(userId, params, checkValues(params, keyInputs(params, inputs), { timeZone: tz }))).values;
    const resolved = await resolveInputs(userId, params, given, { resolver: this.memories ?? null, timeZone: tz });
    const fingerprint = JSON.stringify(Object.keys(resolved.values).sort().map((k) => [k, resolved.values[k]!.value.trim().toLowerCase()]));
    return { given, missing: resolved.missing.map((p) => p.label), fingerprint };
  }

  /** Start a run of `task`. Inputs are checked before anything is written. */
  async start(actor: StartActor, task: Task, opts: StartTaskRunOptions) {
    const userId = actor.id;
    const params = readParameters(task.parameters);
    const timeZone = await this.zone(userId, opts.timeZone);
    const { values: given, files: paramFiles } = await this.fileValues(userId, params, checkValues(params, keyInputs(params, opts.inputs), { timeZone }));
    // The files given with the start (E57.6), each checked: a refusal writes nothing.
    const files = [...paramFiles, ...(opts.files ?? []), ...(await this.givenFiles(userId, opts.fileIds))];
    const resolved = await resolveInputs(userId, params, given, { presets: opts.presets, presetSource: opts.presetSource ?? 'schedule', resolver: this.memories ?? null, timeZone });
    const inputs: RunInputs | null = params.length ? { values: resolved.values, sensitive: resolved.sensitive, identity: resolved.identity } : null;
    // The task's outputs as they are now (E39.5, #600): a run keeps its own copy, so a later edit never relabels it, and no caller can redefine them.
    const outputsSpec = outputsSpecOf(task.outputs);
    const base = {
      ...opts.data,
      userId,
      taskId: task.id,
      profile: opts.pin ? opts.pin.profile : task.profile,
      hostId: opts.pin ? opts.pin.hostId : task.hostId,
      hostFallback: opts.pin ? opts.pin.hostFallback : task.hostFallback,
      // Fixed here, from the task or the owner's request: nothing the run reads can change it (#755).
      recordVideo: opts.record ?? task.recordVideo,
      // The same for call audio (E64.16): a task parameter value, a page or a call never changes it.
      recordCalls: opts.recordCalls ?? task.recordCalls,
      ...(inputs ? { inputs: inputs as unknown as Prisma.InputJsonValue } : {}),
      ...(outputsSpec ? { outputsSpec: outputsSpec as unknown as Prisma.InputJsonValue } : {}),
      // What the run was given (E57.6), next to whatever its context already holds. No file: the context is written as before.
      ...(files.length ? { context: withGivenFiles(opts.data.context, files) } : {}),
    };
    const db = this.prisma.forUser({ userId });
    const notes = opts.notes?.length ? { steps: { create: opts.notes.slice(0, 5).map((summary, i) => ({ seq: i + 1, kind: 'note', action: 'preflight', ok: true, summary: summary.slice(0, 2000), durationMs: 0 })) } } : {};
    if (resolved.missing.length === 0) {
      const run = await db.run.create({ data: { ...base, ...notes, goal: params.length ? renderRunGoal(task.goal, params, resolved.values) : task.goal }, omit: { transcript: true } });
      await enqueueGoalRun(this.jobs, { runId: run.id, userId, orgId: actor.activeOrgId ?? null }, opts.reason);
      await enqueueRunTitle(this.jobs, { runId: run.id, userId, orgId: actor.activeOrgId ?? null });
      return { run, formQuestionId: null } satisfies StartedTaskRun<typeof run>;
    }
    // Missing values: the run waits on one form, before any browser or model (#552).
    const now = new Date();
    const expiresAt = new Date(now.getTime() + FORM_TIMEOUT_MS);
    const { run, question } = await this.prisma.$transaction(async (tx) => {
      const r = await tx.run.create({ data: { ...base, ...notes, goal: task.goal, status: 'waiting_human', waitingSince: now }, omit: { transcript: true } });
      const q = await tx.question.create({
        data: {
          ownerUserId: userId,
          askedBy: `run:${r.id}`,
          runId: r.id,
          input: 'form',
          kind: 'other',
          prompt: `A few details to start "${task.name.slice(0, 200)}": ${resolved.missing.map((p) => p.label).join(', ')}`.slice(0, 2000),
          fields: formFields(resolved.missing) as unknown as Prisma.InputJsonValue,
          ...(opts.data.clientId !== undefined || opts.data.clientName !== undefined ? { clientId: (opts.data.clientId as string | null) ?? null, clientName: (opts.data.clientName as string | null) ?? null, grantId: (opts.data.grantId as string | null) ?? null } : {}),
          expiresAt,
        },
      });
      return { run: r, question: q };
    });
    this.log.log(`run ${run.id}: waiting for ${resolved.missing.length} value(s) before it starts`);
    await recordRequestInChat(this.prisma, question, this.log);
    // The run's trace shows the form like any other question (E40.2, #686): the step that asked, linked to the question.
    await this.traceStep(run.id, question.id, { action: null, args: { kind: 'other', input: 'form' }, ok: true, summary: `asked a person (other): ${maskSensitive(question.prompt).text.slice(0, 300)}` });
    await this.events.emit({ type: 'question.asked', questionId: question.id, ownerUserId: userId, runId: run.id, input: 'form', kind: 'other', status: 'pending' });
    await this.tasks.events?.publish({ type: 'run.status', runId: run.id, ownerUserId: userId, status: 'waiting_human' });
    await this.notifier?.needsYou(userId, { ...run, handoffId: null }, question.prompt, 'other', 'form', expiresAt).catch((e: unknown) => this.log.warn(`run ${run.id}: could not notify: ${e instanceof Error ? e.message : String(e)}`));
    return { run, formQuestionId: question.id } satisfies StartedTaskRun<typeof run>;
  }

  /**
   * Check a form's answer against its fields (before the answer is recorded):
   * every key a field, every required field given, every value valid.
   * 400 `INVALID_INPUT` with `details.issues` per key.
   */
  async checkForm(userId: string, q: Pick<Question, 'fields' | 'runId'>, raw: Record<string, string>): Promise<Record<string, string>> {
    const fields = ((q.fields as unknown as FormField[] | null) ?? []).map((f) => ({ ...f, required: f.required !== false })) as TaskParameter[];
    const issues: { key: string; message: string }[] = [];
    const known = new Set(fields.map((f) => f.key));
    for (const k of Object.keys(raw)) if (!known.has(k)) issues.push({ key: k, message: 'Not a field of this form' });
    const present: Record<string, string> = {};
    for (const f of fields) {
      const v = raw[f.key];
      if (v === undefined || String(v).trim() === '') {
        if (f.required) issues.push({ key: f.key, message: 'Enter a value' });
      } else present[f.key] = v;
    }
    if (issues.length) throw new BadRequestException({ code: 'INVALID_INPUT', message: issues.map((i) => `${i.key}: ${i.message}`).join('; '), details: { issues } });
    const timeZone = await this.zone(userId);
    return (await this.fileValues(userId, fields, checkValues(fields, present, { timeZone }))).values;
  }

  /** The values as a stored answer shows them: masked (#538). */
  maskedFields(values: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, maskSensitive(v).text]));
  }

  /** The form was answered (and recorded): fill the goal and queue the run. A run that moved on meanwhile is left alone. */
  async complete(actor: StartActor, q: Pick<Question, 'id' | 'runId' | 'fields'>, values: Record<string, string>): Promise<void> {
    if (!q.runId) return;
    const db = this.prisma.forUser({ userId: actor.id });
    const run = await db.run.findFirst({ where: { id: q.runId }, select: { id: true, status: true, handoffId: true, goal: true, inputs: true, context: true, task: { select: { goal: true, parameters: true } } } });
    if (!run || run.status !== 'waiting_human' || run.handoffId) return;
    const prior = readRunInputs(run.inputs) ?? { values: {}, sensitive: [], identity: [] };
    const fields = (q.fields as unknown as FormField[] | null) ?? [];
    const asked: RunInputs['values'] = {};
    for (const [k, v] of Object.entries(values)) asked[k] = { value: v, source: 'asked' satisfies InputSource, label: fields.find((f) => f.key === k)?.label ?? k };
    const all = { ...prior.values, ...asked };
    // The task's definitions when it still exists; else the form's fields (the task was deleted while it waited).
    const params = run.task ? readParameters(run.task.parameters) : (fields as TaskParameter[]);
    const goal = renderRunGoal(run.task?.goal ?? run.goal, params, all);
    // A file the form gave (E57.6, already checked by `checkForm`): the run is given it. One that vanished since is left out; the goal
    // still names its handle, so the file tool says it is gone and the agent asks.
    const fileFields = (fields as TaskParameter[]).filter((f) => f.type === 'file' && values[f.key] !== undefined);
    const formFiles: GivenFile[] = [];
    for (const f of fileFields) {
      const file = await this.given?.one(actor.id, values[f.key]!).catch(() => null);
      if (file) formFiles.push(file);
    }
    const context = formFiles.length ? withGivenFiles(run.context, formFiles) : undefined;
    await db.run.updateMany({ where: { id: run.id, status: 'waiting_human' }, data: { goal, inputs: { values: all, sensitive: prior.sensitive, identity: prior.identity ?? [] } as unknown as Prisma.InputJsonValue, ...(context !== undefined ? { context } : {}) } });
    await this.traceStep(run.id, q.id, { action: 'answered', ok: true, summary: answerSummary({ kind: 'other', input: 'form', completed: true, outcome: 'completed' }) });
    try {
      await this.tasks.transition(actor.id, run.id, 'queued');
    } catch (e) {
      this.log.warn(`run ${run.id}: not queued after its form: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    await enqueueGoalRun(this.jobs, { runId: run.id, userId: actor.id, orgId: actor.activeOrgId ?? null }, 'run_started');
    // After the form: the title is written from the goal with its values, not from the template.
    await enqueueRunTitle(this.jobs, { runId: run.id, userId: actor.id, orgId: actor.activeOrgId ?? null });
  }

  /**
   * A step of the run's trace for its form (E40.2): the ask, then the answer, each once per question. Never fails the
   * start or the answer: a failure is logged.
   */
  private async traceStep(runId: string, questionId: string | null, step: { action: string | null; args?: Record<string, unknown>; ok: boolean; summary: string }): Promise<void> {
    try {
      if (questionId && (await this.prisma.runStep.count({ where: { runId, kind: 'handoff', action: step.action, questionId } })) > 0) return;
      const last = await this.prisma.runStep.aggregate({ where: { runId }, _max: { seq: true } });
      await this.prisma.runStep.create({
        data: { runId, seq: (last._max.seq ?? 0) + 1, kind: 'handoff', action: step.action, ...(step.args ? { args: step.args as Prisma.InputJsonValue } : {}), ok: step.ok, summary: step.summary, durationMs: 0, ...(questionId ? { questionId } : {}) },
      });
    } catch (e) {
      this.log.warn(`run ${runId}: could not record the form step: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The form was declined or expired: the run ends `cancelled`, "The values were not provided." */
  async abandon(ownerUserId: string, runId: string | null): Promise<void> {
    if (!runId) return;
    const run = await this.prisma.forUser({ userId: ownerUserId }).run.findFirst({ where: { id: runId }, select: { status: true, handoffId: true } });
    if (!run || run.status !== 'waiting_human' || run.handoffId) return;
    const form = await this.prisma.question.findFirst({ where: { runId, input: 'form' }, orderBy: { createdAt: 'desc' }, select: { id: true, status: true } });
    if (form) await this.traceStep(runId, form.id, { action: 'answered', ok: false, summary: answerSummary({ kind: 'other', input: 'form', completed: false, outcome: form.status === 'expired' ? 'expired' : 'cancelled' }) });
    await this.tasks.transition(ownerUserId, runId, 'cancelled', { error: VALUES_NOT_PROVIDED, stopReason: 'cancelled' }).catch((e: unknown) => this.log.warn(`run ${runId}: not cancelled after its form: ${e instanceof Error ? e.message : String(e)}`));
  }
}
