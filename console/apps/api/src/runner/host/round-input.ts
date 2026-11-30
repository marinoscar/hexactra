// How a round of a run is shown to the model (E58.18, #1247): the browser toolset's screen (`observeRound`, `assembleRoundInput`), and the
// pages `file_view` asked to see (the files toolset's `withViewedPages`, `withFilePageParts`) after the screenshots and before the status.
// One function each for the host's profile and the scenario kit, so a scenario measures what a run gets. Without pages due, both are exactly
// the browser toolset's own.
import { isViewedPage, withFilePageParts, withViewedPages, type FilesContext } from '@marinoscar/hexactra-files-agent';
import type { Observation } from '@marinoscar/hexactra-agent';
import { assembleRoundInput, observeRound } from '@marinoscar/hexactra-browser-agent/round';

/** The round's observation: the screen when the model can see it, then the file pages due (they need no browser). */
export async function observeRunRound(ctx: unknown): Promise<Observation> {
  const observation = await observeRound(ctx as never);
  const c = ctx as FilesContext;
  return c.ext?.files ? withViewedPages(c, observation) : observation;
}

/** The round's input: the browser toolset's, with the file pages added when the round has any. */
export function assembleRunInput(text: string, observation: Observation, status: string): unknown {
  const pages = observation.images.filter(isViewedPage);
  if (!pages.length) return assembleRoundInput(text, observation, status);
  const screens = observation.images.filter((i) => !isViewedPage(i));
  return withFilePageParts(assembleRoundInput(text, { ...observation, images: screens }, status), text, status, pages);
}
