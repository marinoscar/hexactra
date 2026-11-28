import { maskText } from '@app/shared/sensitive-patterns';

/** How much of a goal stands in for a title. */
export const RUN_LABEL_MAX = 80;

interface Labelled {
  /** The run's short title (E55.2): '' or absent until it is written, when titles are off, and for runs from before. */
  title?: string | null;
  goal: string;
  taskName?: string | null;
}

/** The start of a goal as one line: its first sentence or line, cut at a word, masked as the run page shows a goal. */
export function goalExcerpt(goal: string, max = RUN_LABEL_MAX): string {
  const line = maskText(goal).text.replace(/[⟦⟧]/gu, '').replace(/\s+/gu, ' ').trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * What a run is called on a page (E55.4, #1097): its short title; without one,
 * the task's name; without a task, the start of its goal. Never the whole goal:
 * that is read on the run page, under the heading.
 */
export function runLabel(run: Labelled, taskName?: string | null): string {
  return run.title?.trim() || (taskName ?? run.taskName)?.trim() || goalExcerpt(run.goal);
}

/**
 * What a run is called in a list of runs, where the task's name is already
 * shown beside it: its short title, else the start of its goal (runs of one
 * task differ by their values, which the goal holds).
 */
export function runRowLabel(run: Labelled): string {
  return run.title?.trim() || goalExcerpt(run.goal, 160);
}
