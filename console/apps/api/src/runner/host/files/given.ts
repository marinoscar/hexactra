// The files the owner gave the run (E57.6, #1140): one line of the stable prefix, built by the files toolset from what the run recorded
// when it was created (`runs.context.files`). Shown only to a run that has the file tools (`ctx.ext.files`), since nothing else can use a
// handle. A run that was given no file gets no line: its input is byte-identical (`test/runner-characterisation.db.spec.ts`).
// The line is data: it names files and grants nothing. The store checks every use (`FILE_EXPIRED` once a file is gone).
import { givenFilesBlock } from '@marinoscar/hexactra-files-agent/given';

import { readGivenFiles } from '../../../agent-files/given-files';

/** The line, or none: `filesOn` is whether this job has the file tools. */
export function givenFilesLines(filesOn: boolean, context: unknown): string[] {
  if (!filesOn) return [];
  const block = givenFilesBlock(readGivenFiles(context));
  return block ? [block] : [];
}
