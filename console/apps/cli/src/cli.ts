#!/usr/bin/env node
import { createCli, EXIT, exitCodeFor, formatError } from '@marinoscar/platform-cli';

import { APP_CLI_OPTIONS } from './app.js';
import { helpBanner, isTopLevelHelp } from './brand.js';
import { consoleApi, consoleWebUrl } from './console-api.js';
import { LESSONS_OFFER, runLessonsAfterDeploy, takeLessonsFlag } from './deploy-lessons.js';

// Set exitCode and return; never process.exit(), which truncates piped output.
async function main(): Promise<void> {
  let cli: ReturnType<typeof createCli>;
  try {
    cli = createCli(APP_CLI_OPTIONS);
  } catch (error) {
    process.stderr.write(`${formatError(error)}\n`);
    process.exitCode = exitCodeFor(error);
    return;
  }
  // `deploy update --lessons` (E61.8, #1393): the flag is this app's, the command the platform's, so it is taken off the line here.
  const { argv, lessons, deployUpdate } = takeLessonsFlag(process.argv.slice(2));
  // The brand banner above the top-level help (the platform builds the help text; this only prefixes it).
  if (isTopLevelHelp(argv)) process.stdout.write(helpBanner(process.stdout, process.env, argv));
  process.exitCode = await cli.run(argv);
  // After a deploy that succeeded only, and never changing its exit code.
  if (deployUpdate && process.exitCode === 0 && !argv.includes('--help') && !argv.includes('-h')) {
    const log = (line: string): void => void process.stdout.write(`${line}\n`);
    if (!lessons) log(LESSONS_OFFER);
    else {
      let webUrl: string | null = null;
      try {
        webUrl = consoleWebUrl();
      } catch {
        webUrl = null;
      }
      try {
        await runLessonsAfterDeploy({ api: consoleApi(), webUrl, pollMs: 10_000, log });
      } catch (error) {
        log(`Lessons: skipped — ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

// The reader went away (`hexactra … | head`, `| grep -q`): stop quietly, as Unix tools do, instead of crashing on EPIPE.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(process.exitCode ?? 0);
    throw error;
  });
}

process.on('unhandledRejection', (reason) => {
  process.stderr.write(`${formatError(reason)}\n`);
  process.exitCode = EXIT.FAILURE;
});

void main();
