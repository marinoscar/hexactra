import { CLI_NAME } from '@app/shared';

import { formatSetupPlan, formatSetupResult, planAndroidSetup, runAndroidSetup, type SetupContext } from './android-setup.js';

/** `hexactra android setup [--dry-run]`: print the plan, run it, say what is left. */
export async function androidSetupAction(
  options: { dryRun?: boolean | undefined },
  ctx: SetupContext & { write?: (text: string) => void } = {},
): Promise<void> {
  const write = ctx.write ?? ((text: string) => void process.stderr.write(text));
  const plan = planAndroidSetup(ctx);
  write(formatSetupPlan(plan));
  if (plan.problem !== undefined) {
    process.exitCode = 1;
    return;
  }
  if (options.dryRun === true) {
    write(`\nDry run: nothing was changed. Run \`${CLI_NAME} android setup\` to apply it.\n`);
    return;
  }
  write('\n');
  const result = await runAndroidSetup(plan);
  write(formatSetupResult(plan, result));
  if (!result.ok) process.exitCode = 1;
}
