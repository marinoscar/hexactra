// The phone fields of a task on the command line (E64.16, #1519): `--record-calls` / `--no-record-calls`, `--phone-instructions <text>` and
// `--allowed-numbers <list>` on `tasks create` and `tasks update`, and the line `tasks show` prints. The server checks the numbers with the
// phone number gate's rule and stores them in E.164 (a refusal is its `INVALID_PHONE_NUMBER`, printed as it answers).
import type { Command } from 'commander';

export interface TaskPhoneFields {
  recordCalls?: boolean;
  phoneInstructions?: string | null;
  allowedNumbers?: string[];
}

export interface PhoneOptions {
  recordCalls?: boolean;
  phoneInstructions?: string;
  allowedNumbers?: string;
}

/** Adds the three options to a `tasks create` or `tasks update` command. */
export function phoneOptions(cmd: Command): Command {
  return cmd
    .option('--record-calls', "record the audio of this task's phone calls (the call announces it)")
    .option('--no-record-calls', "do not record this task's phone calls")
    .option('--phone-instructions <text>', 'how the phone agent speaks on these calls ("" uses your default)')
    .option('--allowed-numbers <numbers>', 'comma-separated United States numbers the calls may dial ("" for any number you give)');
}

/** The numbers of `--allowed-numbers`: split on commas and semicolons (a number keeps its spaces, brackets and dashes). */
export function splitNumbers(text: string): string[] {
  return text
    .split(/[,;]/)
    .map((n) => n.trim())
    .filter(Boolean);
}

/** The request fields of the options given; none when no phone option was passed. */
export function phoneBody(o: PhoneOptions): TaskPhoneFields {
  return {
    ...(o.recordCalls !== undefined ? { recordCalls: o.recordCalls } : {}),
    ...(o.phoneInstructions !== undefined ? { phoneInstructions: o.phoneInstructions.trim() ? o.phoneInstructions : null } : {}),
    ...(o.allowedNumbers !== undefined ? { allowedNumbers: splitNumbers(o.allowedNumbers) } : {}),
  };
}

/** What `tasks show` prints for a task with any phone field set; null for a task without. The instructions are named, never printed in full. */
export function phoneLine(t: TaskPhoneFields): string | null {
  const numbers = t.allowedNumbers ?? [];
  if (!t.recordCalls && !t.phoneInstructions && numbers.length === 0) return null;
  return `phone calls: ${numbers.length ? `only ${numbers.join(', ')}` : 'any number you give'}; ${t.recordCalls ? 'recorded' : 'not recorded'}; ${t.phoneInstructions ? 'own instructions' : 'your default instructions'}`;
}
