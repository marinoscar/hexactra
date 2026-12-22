// What the owner answered a run's questions (E64.40, #1616), as text of their own for the phone: a number they typed is one they gave, and a
// name or a choice may say which contact they mean. Read by `voice-port.ts` only.
import { answeredByTheOwner } from '../../questions/channels/channel-rules';
import type { QuestionOption } from '../../questions/questions.contract';
import type { HostDeps } from './deps';

export interface OwnerAnswers {
  /** Their own words: they give numbers and names. */
  typed: string[];
  /** The label of the option they picked. The model wrote it, so it may say which contact they mean, but a number in it is not one they gave. */
  chosen: string[];
}

/**
 * The answers of this run. An answer an AI app relayed is the app's text, not the owner's: it counts only in a run an app started (`appRun`),
 * where the owner already let the app name who is called (`allowCalls`), as its goal does. A failed read is none: fewer numbers, never more.
 */
export async function ownerAnswersOf(d: Pick<HostDeps, 'prisma' | 'log'>, q: { userId: string; runId: string; appRun: boolean }): Promise<OwnerAnswers> {
  const out: OwnerAnswers = { typed: [], chosen: [] };
  try {
    const rows = await d.prisma.question.findMany({ where: { runId: q.runId, ownerUserId: q.userId, status: 'answered', input: { in: ['text', 'choice'] } }, orderBy: { createdAt: 'asc' }, take: 100, select: { input: true, options: true, response: true, answeredChannel: true } });
    for (const row of rows) {
      const value = (row.response as { value?: unknown } | null)?.value;
      if (typeof value !== 'string' || !answeredByTheOwner(row.answeredChannel, q.appRun)) continue;
      if (row.input === 'text') out.typed.push(value);
      else out.chosen.push(((row.options as unknown as QuestionOption[] | null) ?? []).find((o) => o.id === value)?.label ?? value);
    }
  } catch (e) {
    d.log.warn(`run ${q.runId}: the owner's answers could not be read for the phone (${e instanceof Error ? e.name : 'error'})`);
  }
  return out;
}
