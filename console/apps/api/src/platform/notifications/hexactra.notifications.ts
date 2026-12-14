import type { BrowserNotificationTemplate, NotificationRegistration, PushPayloadHook } from '@marinoscar/platform-api/notifications';

import { connectionProblem } from '@app/shared/connection-problems';
import { isSliceEnabled } from '../slices/manifest';

/** Web Push to the Android app exists only with its slice. */
const PUSH = isSliceEnabled('android-app') ? (['push', 'android_app'] as const) : (['push'] as const);

/** Event keys. Permanent. */
export const RUN_NEEDS_YOU_EVENT = 'runs.needs_you';
export const RUN_FINISHED_EVENT = 'runs.finished';
export const SCHEDULE_FAILING_EVENT = 'schedules.failing';
/** A scheduled run's pre-flight (E59.3, #1294) found a problem ten minutes before it: once per firing. The run still starts. */
export const TASK_PREFLIGHT_FAILED_EVENT = 'tasks.preflight_failed';
/** A task's saved procedure stopped working and was switched off (E46.12): once per suspension. */
export const KGRAPH_SUSPENDED_EVENT = 'kgraph.suspended';
/** A task switched to "Learn and reuse" by itself after clean learning (E59.8): once per task, with a link to the task, where Undo is. */
export const KGRAPH_REUSE_ON_EVENT = 'kgraph.reuse_on';
export const RUN_REMINDER_EVENT = 'runs.needs_you_reminder';
export const QUESTION_ASKED_EVENT = 'questions.asked';
/** Run retention (#422): the default rule is about to delete runs for the first time. */
export const RUN_RETENTION_NOTICE_EVENT = 'runs.retention_notice';
/** A chat run went over one of its usual limits and is still working (#537): once per run. */
export const RUN_OVER_BUDGET_EVENT = 'runs.over_budget';
/** A run has been paused for an hour (E38.2): once per pause; nothing is sent before. */
export const RUN_STILL_PAUSED_EVENT = 'runs.still_paused';
/** Steps of a run went ahead on saved approvals (#555): once, at the end of the run. */
export const RUN_SAVED_APPROVALS_EVENT = 'runs.saved_approvals_used';
/** A scheduled run signed in with a saved login (E37.3): once per run, grouped, at the end of the run. */
export const RUN_SAVED_LOGIN_EVENT = 'runs.saved_login_used';
/** A run typed a saved card at a shop (E37.7): once per use, attended or not, with the shop and the amount. */
export const RUN_CARD_USED_EVENT = 'runs.card_used';
/** The amount a run read on the confirmation page differs from the one it declared before paying (E37.7). */
export const RUN_CARD_AMOUNT_MISMATCH_EVENT = 'runs.card_amount_mismatch';
/** The owner's Vault refused the saved grant (revoked, replayed or expired) and must be connected again (E37.2): once per episode. */
export const SECRETS_NEEDS_RECONNECT_EVENT = 'secrets.needs_reconnect';
/** A sign-in the owner ticked "Save this sign-in" for could not be saved (E37.16): once per sign-in, naming the site only. */
export const SECRETS_SIGN_IN_NOT_SAVED_EVENT = 'secrets.sign_in_not_saved';
/** A connected account (Google, Microsoft) stopped working and must be connected again (E39.2): once per episode. */
export const CONNECTION_NEEDS_RECONNECT_EVENT = 'connections.needs_reconnect';
/** An MCP server changed a tool the owner had enabled, or offered a new one (E39.9): those tools are off until the owner reviews them. */
export const CONNECTION_MCP_TOOLS_CHANGED_EVENT = 'connections.mcp_tools_changed';
/** A delivery after a run failed for good (E39.6): once per task per day. Names the kind and the reason, never an address, a subject or a file name. */
export const DELIVERY_FAILED_EVENT = 'deliveries.failed';
/** A mail trigger needs the owner (E39.8): its account must be connected again, it keeps failing, it skipped unverified senders or hit its daily limit. Once per episode or day. */
export const MAIL_TRIGGER_ATTENTION_EVENT = 'mail_triggers.attention';
/** A health check failed (E59.2): a run of a task with the check on failed, got stuck, had to ask for a sign-in or a code, or was slow. Once per run. */
export const TASK_HEALTH_CHECK_FAILED_EVENT = 'tasks.health_check_failed';
/** The weekly run review is ready (E59.7): once per owner and week, Monday 08:00 their time, with the top 3 findings and their fixes. */
export const RUN_WEEKLY_REVIEW_EVENT = 'runs.weekly_review';
/** The agent on a phone call asked for the owner (E64.12, #1515): his phone is about to ring with the call. Once per transfer. */
export const CALL_TRANSFERRING_EVENT = 'calls.transferring';

const str = (d: unknown, k: string) => (typeof (d as Record<string, unknown>)[k] === 'string' ? String((d as Record<string, unknown>)[k]) : '');
/** A call's id, before it goes into a link. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const trim = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * The link of a request, with the buttons' token (shared by the request and
 * its reminders): the Inbox, or the chat for a run a chat started (#488), where
 * the request is answered in the thread. Both carry `run` and `a`, which the
 * service worker's buttons read (apps/web/src/notificationActions.ts).
 */
export const requestLink = (d: unknown): string => {
  const runId = str(d, 'runId');
  const chat = str(d, 'conversationId');
  const page = chat ? `/chat/${encodeURIComponent(chat)}` : '/inbox';
  return runId ? `${page}?run=${encodeURIComponent(runId)}${str(d, 'actionToken') ? `&a=${encodeURIComponent(str(d, 'actionToken'))}` : ''}` : page;
};
/** Where a finished run is read: its chat (the result is in the thread), else the run's page. */
export const finishedLink = (d: unknown): string => (str(d, 'conversationId') ? `/chat/${encodeURIComponent(str(d, 'conversationId'))}` : `/runs/${str(d, 'runId')}`);

const needsYou: BrowserNotificationTemplate = (d) => ({
  title: 'An agent needs you',
  body: trim(str(d, 'prompt') || (str(d, 'conversationId') ? 'Answer its request in the chat.' : 'Answer its request in the Inbox.'), 180),
  // A deep link to this run's request: the web app, the installed PWA and the
  // Android app all open the Inbox with it in front (the chat, for a chat's run).
  // `a`: the notification buttons' single-use token (RunActionTokens), read by
  // the service worker (apps/web/src/sw.ts); the Inbox ignores it.
  link: requestLink(d),
});
const reminder: BrowserNotificationTemplate = (d) => {
  const left = Number((d as { minutesLeft?: unknown }).minutesLeft);
  const final = (d as { final?: unknown }).final === true && Number.isFinite(left);
  return {
    title: final ? `Expires in ${Math.max(1, Math.round(left))} min: an agent needs you` : 'Still waiting for you',
    body: trim(str(d, 'prompt') || str(d, 'goal') || 'An agent is waiting for your answer in the Inbox.', 180),
    link: requestLink(d),
  };
};
const asked: BrowserNotificationTemplate = (d) => {
  const id = str(d, 'questionId');
  // A deep link to the question (/inbox/q/<id>); `a`: the quick-answer
  // buttons' single-use token, read by the service worker, ignored by the page.
  const token = str(d, 'actionToken');
  return {
    title: 'A question for you',
    body: trim(str(d, 'prompt') || 'Answer it in the Inbox.', 180),
    link: id ? `/inbox/q/${encodeURIComponent(id)}${token ? `?a=${encodeURIComponent(token)}` : ''}` : '/inbox',
  };
};
const finished: BrowserNotificationTemplate = (d) => ({
  title: str(d, 'status') === 'succeeded' ? 'Run finished' : `Run ${str(d, 'status') || 'ended'}`,
  body: trim(`${str(d, 'goal')}${str(d, 'result') ? ` — ${str(d, 'result')}` : ''}`, 180),
  link: finishedLink(d),
});
const overBudget: BrowserNotificationTemplate = (d) => ({
  title: 'Still working, over its usual limit',
  body: trim(`${str(d, 'usedOfLimit') ? `${str(d, 'usedOfLimit')} ${str(d, 'budget')}. ` : ''}${str(d, 'goal')}`, 180),
  link: finishedLink(d),
});
const kgraphSuspended: BrowserNotificationTemplate = (d) => ({
  title: 'A saved procedure was switched off',
  body: trim(`The saved procedure for ${str(d, 'task')} stopped working and was switched off. The task still runs with AI.`, 180),
  link: str(d, 'url') || undefined,
});
const kgraphReuseOn: BrowserNotificationTemplate = (d) => ({
  title: 'Now replays its learned steps',
  body: trim(`${str(d, 'task')} now replays its learned steps. Its next run checks them first. Open the task to undo.`, 180),
  link: str(d, 'url') || undefined,
});
const stillPaused: BrowserNotificationTemplate = (d) => ({
  title: 'Still paused',
  body: trim(str(d, 'goal'), 180),
  link: finishedLink(d),
});
const savedApprovals: BrowserNotificationTemplate = (d) => ({
  title: 'Went ahead on a saved approval',
  body: trim(str(d, 'line') || 'Steps of a run went ahead on your saved approvals.', 180),
  link: `/runs/${str(d, 'runId')}`,
});
const savedLoginUsed: BrowserNotificationTemplate = (d) => ({
  title: 'Signed in with a saved login',
  body: trim(str(d, 'line') || 'A scheduled run signed in with a saved login.', 180),
  link: `/runs/${str(d, 'runId')}`,
});
const cardUsed: BrowserNotificationTemplate = (d) => ({
  title: 'A saved card was used',
  body: trim(str(d, 'line') || 'An agent paid with a saved card.', 180),
  link: `/runs/${str(d, 'runId')}`,
});
const cardAmountMismatch: BrowserNotificationTemplate = (d) => ({
  title: 'The amount charged differs',
  body: trim(str(d, 'line') || 'The amount an agent read on the confirmation page differs from the one it declared.', 180),
  link: `/runs/${str(d, 'runId')}`,
});
export const callTransferring: BrowserNotificationTemplate = (d) => ({
  title: 'Your phone will ring: a call for you',
  body: trim(`The agent on a call needs you and is connecting you now. ${str(d, 'goal')}`, 180),
  // The run page at the call's live panel (E64.18); a chat's run opens its chat.
  link: str(d, 'conversationId') || !UUID.test(str(d, 'callId')) ? finishedLink(d) : `/runs/${str(d, 'runId')}#call-${str(d, 'callId')}`,
});
const secretsNeedsReconnect: BrowserNotificationTemplate = () => ({
  title: 'Reconnect your Vault',
  body: 'Vault no longer accepts the connection, so agents cannot use your saved logins. Connect it again in Settings → Saved logins.',
  link: '/settings/secrets',
});
const signInNotSaved: BrowserNotificationTemplate = (d) => ({
  title: 'Sign-in not saved',
  body: trim(`Could not save the sign-in for ${str(d, 'site') || 'the site'}; it will be offered at the next sign-in.`, 180),
  link: '/settings/secrets',
});
/** E58.17: the same headline as the card and the Test dialog (the shared table), from the closed reason code only. */
const connectionNeedsReconnect: BrowserNotificationTemplate = (d) => ({
  title: `Reconnect ${trim(str(d, 'label') || 'an account', 60)}`,
  body: trim(connectionProblem(str(d, 'reason') || 'CONNECTION_NEEDS_RECONNECT', { provider: str(d, 'provider') }).text, 180),
  link: '/settings/connections',
});
const connectionMcpToolsChanged: BrowserNotificationTemplate = (d) => {
  const n = Number((d as { count?: unknown }).count) || 1;
  return {
    title: 'An MCP server changed its tools',
    body: trim(`The connection ${str(d, 'label') || 'to an MCP server'} changed ${n} tool${n === 1 ? '' : 's'}. ${n === 1 ? 'It is' : 'They are'} off until you review ${n === 1 ? 'it' : 'them'} in Settings → Accounts and tools.`, 180),
    link: '/settings/connections',
  };
};
const deliveryFailed: BrowserNotificationTemplate = (d) => ({
  title: 'A delivery after a run failed',
  body: trim(str(d, 'line') || 'A result could not be sent. Open the run to see why.', 180),
  link: str(d, 'runId') ? `/runs/${encodeURIComponent(str(d, 'runId'))}` : '/tasks',
});
/** "Marriott keep-alive needs attention" / "marriott.com asked for the password (saved login rejected). Update your saved login…". It leads to the run. */
const healthCheckFailed: BrowserNotificationTemplate = (d) => ({
  title: trim(str(d, 'title') || 'A health check needs attention', 120),
  body: trim([str(d, 'reason'), str(d, 'fix')].filter(Boolean).join('. ') || 'Open the run to see what broke.', 220),
  link: str(d, 'runId') ? `/runs/${encodeURIComponent(str(d, 'runId'))}` : '/tasks',
});
const MAIL_TRIGGER_TEXT: Record<string, { title: string; body: (task: string) => string }> = {
  needs_reconnect: { title: 'An email trigger stopped', body: (t) => `The account behind the email trigger on "${t}" must be connected again. Nothing starts until you do.` },
  failing: { title: 'An email trigger keeps failing', body: (t) => `The email trigger on "${t}" could not read the mailbox several times in a row. It keeps trying.` },
  unverified: { title: 'An email failed the sender check', body: (t) => `A message that looked like it matched the email trigger on "${t}" did not pass the provider's sender check (or could not be checked), so nothing started. Open the trigger's history for which.` },
  limit: { title: 'An email trigger hit its daily limit', body: (t) => `The email trigger on "${t}" reached its limit for today. More matching mail will not start runs until tomorrow.` },
  connection_paused: { title: 'An email trigger is waiting', body: (t) => `The account behind the email trigger on "${t}" is paused, so the trigger waits. Resume the account in Settings → Accounts and tools.` },
  connection_removed: { title: 'An email trigger was switched off', body: (t) => `The account behind the email trigger on "${t}" was disconnected, so the trigger is off.` },
};
const mailTriggerAttention: BrowserNotificationTemplate = (d) => {
  const text = MAIL_TRIGGER_TEXT[str(d, 'kind')] ?? MAIL_TRIGGER_TEXT.failing!;
  const task = str(d, 'taskName') || 'a task';
  return { title: text.title, body: trim(text.body(task), 180), link: str(d, 'taskId') ? `/tasks/${encodeURIComponent(str(d, 'taskId'))}#mail-triggers` : '/tasks' };
};
/** Where a failing-schedule notice leads: the task's schedules (`/tasks/:id#schedule`); the Tasks list for a notice without a task id. */
export function failingScheduleLink(taskId: string | null | undefined): string {
  return taskId ? `/tasks/${encodeURIComponent(taskId)}#schedule` : '/tasks';
}
const failing: BrowserNotificationTemplate = (d) => ({
  title: 'A schedule keeps failing',
  body: trim(`"${str(d, 'taskName')}" failed ${String((d as { failures?: number }).failures ?? 3)} times in a row.`, 180),
  link: failingScheduleLink(str(d, 'taskId')),
});

/** Where a pre-flight notice leads: the page with the fix of its first problem, else the task's schedules. */
export function preflightLink(d: unknown): string {
  const fix = str(d, 'fixLink');
  return fix.startsWith('/') && !fix.startsWith('//') ? fix : failingScheduleLink(str(d, 'taskId'));
}
const preflightFailed: BrowserNotificationTemplate = (d) => ({
  title: trim(`${str(d, 'taskName') || 'A scheduled task'} needs attention before it runs`, 120),
  body: trim(str(d, 'line') || 'Something the next scheduled run needs is not ready. The run still starts at its time.', 180),
  link: preflightLink(d),
});

const retentionNotice: BrowserNotificationTemplate = (d) => {
  const days = Number((d as { days?: unknown }).days);
  return {
    title: 'Old runs will be removed',
    body: `Runs older than ${Number.isFinite(days) && days > 0 ? days : 90} days will be removed starting tomorrow. Change this in Settings → Run history.`,
    link: '/settings/run-history',
  };
};

/** Where the weekly review is read: the reviewed week's page. */
export const weeklyReviewLink = (d: unknown): string => (str(d, 'weekStart') ? `/runs/review?week=${encodeURIComponent(str(d, 'weekStart'))}` : '/runs/review');
const weeklyReview: BrowserNotificationTemplate = (d) => {
  const lines = Array.isArray((d as { lines?: unknown }).lines) ? ((d as { lines: unknown[] }).lines.filter((l) => typeof l === 'string') as string[]) : [];
  return { title: str(d, 'title') || 'Weekly run review', body: trim(lines.map((l, i) => `${i + 1}. ${l}`).join(' '), 240), link: weeklyReviewLink(d) };
};

/** What the console tells people about their browser agents. */
export const HEXACTRA_NOTIFICATIONS: readonly NotificationRegistration[] = [
  {
    event: {
      key: RUN_NEEDS_YOU_EVENT,
      label: 'An agent needs you',
      description: 'A run is waiting for a CAPTCHA, a code, a sign-in or your confirmation.',
      channels: ['browser', ...PUSH, 'email'],
      defaultEnabled: true,
    },
    emailTemplate: 'run-needs-you',
    browserTemplate: needsYou,
  },
  {
    event: {
      key: RUN_REMINDER_EVENT,
      label: 'Reminders while an agent waits',
      description: 'If you have not answered a request, a reminder before it expires (and when you asked to be reminded later).',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: reminder,
  },
  {
    event: {
      key: QUESTION_ASKED_EVENT,
      label: 'A question for you',
      description: 'An agent or your automation asks you something outside a browser run.',
      channels: ['browser', ...PUSH, 'email'],
      defaultEnabled: true,
    },
    emailTemplate: 'question-asked',
    browserTemplate: asked,
  },
  {
    event: {
      key: RUN_FINISHED_EVENT,
      label: 'Run finished',
      description: 'A run of yours succeeded, failed or was cancelled.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: finished,
  },
  {
    event: {
      key: RUN_OVER_BUDGET_EVENT,
      label: 'Chat run over its usual limit',
      description: 'A run you started from a chat went over a budget limit. It keeps working; press Stop in the chat to end it.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: overBudget,
  },
  {
    event: {
      key: RUN_STILL_PAUSED_EVENT,
      label: 'Run still paused',
      description: 'A run you paused has been waiting for you to resume it for an hour. It never resumes by itself.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: stillPaused,
  },
  {
    event: {
      key: KGRAPH_SUSPENDED_EVENT,
      label: 'Saved procedure switched off',
      description: "A task's saved procedure kept failing and was switched off. The task still runs with AI; you can restore an earlier version.",
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: kgraphSuspended,
  },
  {
    event: {
      key: KGRAPH_REUSE_ON_EVENT,
      label: 'Task now replays its learned steps',
      description: 'A task in Learn only matched its learned steps on two clean runs and has no step that sends, pays or uploads, so it switched to Learn and reuse. Once per task; Undo on the task page.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: kgraphReuseOn,
  },
  {
    event: {
      key: SCHEDULE_FAILING_EVENT,
      label: 'Schedule failing',
      description: 'A scheduled task failed three times in a row.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: failing,
  },
  {
    event: {
      key: TASK_PREFLIGHT_FAILED_EVENT,
      label: 'Scheduled run needs attention',
      description: 'Ten minutes before a scheduled run, something it needs is not ready (its node, a connection, a saved login, its model). The run still starts at its time.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: preflightFailed,
  },
  {
    event: {
      key: RUN_RETENTION_NOTICE_EVENT,
      label: 'Run history cleanup',
      description: 'Once, before the default retention rule removes old runs of yours for the first time.',
      channels: ['browser'],
      defaultEnabled: true,
    },
    browserTemplate: retentionNotice,
  },
  {
    event: {
      key: RUN_SAVED_APPROVALS_EVENT,
      label: 'Steps on saved approvals',
      description: 'At the end of a run, which steps went ahead without asking because of a saved approval (Settings → Saved approvals).',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: savedApprovals,
  },
  {
    event: {
      key: RUN_SAVED_LOGIN_EVENT,
      label: 'Signed in with a saved login',
      description: 'A scheduled run signed in to a site with one of your saved logins, so nobody had to be there. One notification per run.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: savedLoginUsed,
  },
  {
    event: {
      key: RUN_CARD_USED_EVENT,
      label: 'Saved card used',
      description: 'Every time an agent types a saved card at a shop, whether or not you were watching: the shop and the amount it declared.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: cardUsed,
  },
  {
    event: {
      key: RUN_CARD_AMOUNT_MISMATCH_EVENT,
      label: 'Amount charged differs from the one declared',
      description: 'After a payment with a saved card, when the amount the agent read on the confirmation page differs from the one it declared before paying.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: cardAmountMismatch,
  },
  {
    event: {
      key: SECRETS_NEEDS_RECONNECT_EVENT,
      label: 'Vault needs to be reconnected',
      description: 'Once, when Vault stops accepting the connection (you removed the app in Vault, or its sign-in expired), so agents can no longer use your saved logins.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: secretsNeedsReconnect,
  },
  {
    event: {
      key: SECRETS_SIGN_IN_NOT_SAVED_EVENT,
      label: 'A sign-in could not be saved',
      description: 'When you ticked "Save this sign-in" on a sign-in card and it could not be saved (your provider could not be reached, or it was too late): the site only. It is offered again at the next sign-in.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: signInNotSaved,
  },
  {
    event: {
      key: CONNECTION_NEEDS_RECONNECT_EVENT,
      label: 'A connected account needs to be reconnected',
      description: 'Once, when Google or Microsoft stops accepting a connected account (you removed the app there, changed the password, or the sign-in expired), so agents can no longer use it.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: connectionNeedsReconnect,
  },
  {
    event: {
      key: CONNECTION_MCP_TOOLS_CHANGED_EVENT,
      label: 'An MCP server changed its tools',
      description: 'When an MCP server you connected changes the description or schema of a tool you enabled, or offers a new tool: those tools are switched off until you review them.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: connectionMcpToolsChanged,
  },
  {
    event: {
      key: DELIVERY_FAILED_EVENT,
      label: 'A delivery after a run failed',
      description: 'When the email, row, file or webhook that a task sends after a run could not be delivered (for instance because a connected account needs reconnecting). At most once a day for each task.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: deliveryFailed,
  },
  {
    event: {
      key: TASK_HEALTH_CHECK_FAILED_EVENT,
      label: 'Health check needs attention',
      description: 'A run of a task with Health check on (a keep-alive) failed, got stuck, had to ask you for a sign-in or a code, or took over three times its usual time. Once per run, with what broke and the one thing to do.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: healthCheckFailed,
  },
  {
    event: {
      key: MAIL_TRIGGER_ATTENTION_EVENT,
      label: 'An email trigger needs you',
      description: 'When a task\'s email trigger stops (its account must be connected again), keeps failing, skips a message that failed the sender check, or reaches its daily limit. At most once per cause per day.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: mailTriggerAttention,
  },
  {
    event: {
      key: RUN_WEEKLY_REVIEW_EVENT,
      label: 'Weekly run review',
      description: 'Every Monday at 08:00 your time: what failed, what was slow and what to fix in last week\'s runs, top 3 with their fixes. Only in a week with runs.',
      channels: ['browser', ...PUSH, 'email'],
      defaultEnabled: true,
    },
    emailTemplate: 'run-review',
    browserTemplate: weeklyReview,
  },
  {
    event: {
      key: CALL_TRANSFERRING_EVENT,
      label: 'A call is being transferred to you',
      description: 'The agent on a phone call needs a decision only you can make and is transferring the call to your phone. Answer within 30 seconds, or the agent says you will call back.',
      channels: ['browser', ...PUSH],
      defaultEnabled: true,
    },
    browserTemplate: callTransferring,
  },
];

/**
 * Push extras of the console's events (`NotificationsModule.forRoot({ pushPayload })`):
 * one notification per run on the device (a newer one replaces it: `tag`),
 * and the push service's high urgency when a person must act (a request,
 * a failed run), so a phone in Doze still shows it.
 */
/**
 * The buttons of a request and its reminders (browsers show two at most), only
 * when the notification carries their token. A one-tap answer (a plain
 * confirmation) offers it: Approve, Stop run. Anything that needs the app (a
 * code, a password, a choice, a sign-in) offers to come back to it: Remind me
 * in 15 min (while there is time for it), Stop run.
 */
export function requestActions(data: unknown): { action: string; title: string }[] {
  if (!str(data, 'actionToken')) return [];
  const flag = (k: string) => (data as Record<string, unknown>)[k] === true;
  if (flag('approvable')) return [{ action: 'approve', title: 'Approve' }, { action: 'cancel', title: 'Stop run' }];
  return [...(flag('snoozable') ? [{ action: 'snooze', title: 'Remind me in 15 min' }] : []), { action: 'cancel', title: 'Stop run' }];
}

/**
 * Push extras of the console's events (`NotificationsModule.forRoot({ pushPayload })`):
 * one notification per run on the device (a newer one replaces it: `tag`;
 * the service worker re-alerts on a replacement), and the push service's high
 * urgency when a person must act (a request, its reminders, a failed run), so
 * a phone in Doze still shows it.
 */
export const hexactraPushPayload: PushPayloadHook = (event, data) => {
  const runId = str(data, 'runId');
  if (event.key === RUN_NEEDS_YOU_EVENT || event.key === RUN_REMINDER_EVENT) {
    const actions = requestActions(data);
    return { tag: runId ? `run-${runId}` : 'run', urgency: 'high', ...(actions.length ? { actions } : {}) };
  }
  if (event.key === QUESTION_ASKED_EVENT) {
    // Quick answers only when the notification carries their token (a low-risk
    // confirm, a two-option choice): never for a secret or a high-risk confirm.
    const quick = (data as { quickActions?: unknown }).quickActions;
    const actions =
      str(data, 'actionToken') && Array.isArray(quick)
        ? quick
            .filter((a): a is { action: string; title: string } => typeof a?.action === 'string' && typeof a?.title === 'string')
            .slice(0, 2)
            .map((a) => ({ action: a.action, title: a.title.slice(0, 64) }))
        : [];
    const id = str(data, 'questionId');
    return { tag: id ? `question-${id}`.slice(0, 64) : 'question', urgency: 'high', ...(actions.length ? { actions } : {}) };
  }
  if (event.key === RUN_FINISHED_EVENT) return { tag: runId ? `run-${runId}` : 'run', urgency: str(data, 'status') === 'failed' ? 'high' : 'normal' };
  if (event.key === RUN_STILL_PAUSED_EVENT) return { tag: runId ? `run-${runId}` : 'run', urgency: 'normal' };
  if (event.key === RUN_OVER_BUDGET_EVENT) return { tag: runId ? `run-${runId}` : 'run', urgency: 'normal' };
  if (event.key === RUN_SAVED_APPROVALS_EVENT) return { tag: runId ? `approvals-${runId}`.slice(0, 64) : 'approvals', urgency: 'normal' };
  if (event.key === RUN_SAVED_LOGIN_EVENT) return { tag: runId ? `saved-login-${runId}`.slice(0, 64) : 'saved-login', urgency: 'normal' };
  if (event.key === SECRETS_NEEDS_RECONNECT_EVENT) return { tag: 'secrets-reconnect', urgency: 'normal' };
  if (event.key === SECRETS_SIGN_IN_NOT_SAVED_EVENT) return { tag: `sign-in-not-saved-${str(data, 'site') || 'site'}`.slice(0, 64), urgency: 'normal' };
  if (event.key === CONNECTION_NEEDS_RECONNECT_EVENT) return { tag: `connection-${str(data, 'connectionId') || 'reconnect'}`.slice(0, 64), urgency: 'normal' };
  if (event.key === CONNECTION_MCP_TOOLS_CHANGED_EVENT) return { tag: `connection-tools-${str(data, 'connectionId') || 'changed'}`.slice(0, 64), urgency: 'normal' };
  if (event.key === DELIVERY_FAILED_EVENT) return { tag: `delivery-${str(data, 'taskId') || 'failed'}`.slice(0, 64), urgency: 'normal' };
  if (event.key === TASK_HEALTH_CHECK_FAILED_EVENT) return { tag: `health-${str(data, 'taskId') || 'check'}`.slice(0, 64), urgency: 'high' };
  if (event.key === MAIL_TRIGGER_ATTENTION_EVENT) return { tag: `mail-trigger-${str(data, 'triggerId') || 'attention'}-${str(data, 'kind')}`.slice(0, 64), urgency: 'normal' };
  if (event.key === KGRAPH_REUSE_ON_EVENT) return { tag: `kgraph-reuse-${str(data, 'taskId') || 'on'}`.slice(0, 64), urgency: 'low' };
  if (event.key === KGRAPH_SUSPENDED_EVENT) return { tag: `kgraph-${str(data, 'versionId') || 'suspended'}`.slice(0, 64), urgency: 'normal' };
  if (event.key === TASK_PREFLIGHT_FAILED_EVENT) return { tag: `preflight-${str(data, 'scheduleId') || 'task'}`.slice(0, 64), urgency: 'normal' };
  if (event.key === RUN_WEEKLY_REVIEW_EVENT) return { tag: `weekly-review-${str(data, 'weekStart') || 'week'}`.slice(0, 64), urgency: 'normal' };
  if (event.key === CALL_TRANSFERRING_EVENT) return { tag: runId ? `call-${runId}`.slice(0, 64) : 'call', urgency: 'high' };
  if (event.key === SCHEDULE_FAILING_EVENT) return { tag: `schedule-${str(data, 'scheduleId') || 'failing'}`, urgency: 'normal' };
  return null;
};
