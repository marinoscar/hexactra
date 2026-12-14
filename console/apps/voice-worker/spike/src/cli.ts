// SPIKE (E64.3, #1506). `npm run call -- --to <E.164> --language en|es --goal "..."`, or `--measure menu|dtmf|spam|stop`.
// Refuses to start without every key in the environment, and refuses any number not on SPIKE_ALLOWED_NUMBERS (the owner's own
// numbers and test lines only). Calls are placed one after the other, never at the same time; a call is never redialled.
import { checkAllowed, parseAllowlist, parseArgs, requireEnv, SpikeRefusal, type SpikeBrief, type SpikeEnv } from './brief.ts';
import { planFor, summarizeDtmf, summarizeMenu, summarizeStop, type CallRecord } from './measure.ts';
import { formatCall } from './report.ts';
import { pricesFromEnv } from './stats.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Telnyx's account balance (read only), to compare before and after a series; the key goes in one header only. */
async function telnyxBalance(env: SpikeEnv): Promise<string> {
  try {
    const r = await fetch('https://api.telnyx.com/v2/balance', { headers: { Authorization: `Bearer ${env.TELNYX_API_KEY}` } });
    if (!r.ok) return `unavailable (HTTP ${r.status})`;
    const b = (await r.json()) as { data?: { balance?: string; currency?: string } };
    return `${b.data?.balance ?? '?'} ${b.data?.currency ?? ''}`.trim();
  } catch {
    return 'unavailable (network)';
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const env = requireEnv(process.env);
  const to = checkAllowed(args.brief.to, parseAllowlist(env.SPIKE_ALLOWED_NUMBERS));
  const brief: SpikeBrief = { ...args.brief, to };
  const prices = pricesFromEnv(process.env);
  // Loaded only after the refusals above, so a refused run never loads LiveKit's native bindings.
  const { createLiveKitCallPlacer } = await import('./place-call.ts');
  const placer = createLiveKitCallPlacer(env);

  console.log(`Telnyx balance before: ${await telnyxBalance(env)}`);
  if (args.measure === null) {
    const call = await placer.placeCall(brief);
    console.log(formatCall(brief, call, prices));
  } else {
    const plan = planFor(args.measure, args.count, args.stopAfterS);
    console.log(`measure ${plan.kind} (question ${plan.question}): ${plan.calls} call(s), one at a time`);
    const calls: CallRecord[] = [];
    for (let i = 0; i < plan.calls; i++) {
      if (i > 0) await sleep(plan.pauseS * 1000);
      const call = await placer.placeCall(brief, plan.stopAfterS === null ? {} : { stopAfterAnswerMs: plan.stopAfterS * 1000 });
      calls.push(call);
      console.log(`\n--- call ${i + 1}/${plan.calls} ---\n${formatCall(brief, call, prices)}`);
      if (call.outcome === 'unknown') {
        console.log('outcome unknown: the series stops (a call of unknown outcome is never followed by another automatically)');
        break;
      }
    }
    console.log('\nsummary:');
    if (plan.kind === 'menu') console.log(JSON.stringify(calls.map((c) => summarizeMenu(c))));
    if (plan.kind === 'dtmf') console.log(JSON.stringify(summarizeDtmf(calls)));
    if (plan.kind === 'stop') console.log(JSON.stringify(summarizeStop(calls)));
    if (plan.kind === 'spam') console.log(JSON.stringify(calls.map((c) => c.outcome)));
    for (const n of plan.ownerNotes) console.log(`owner notes: ${n}`);
  }
  console.log(`Telnyx balance after: ${await telnyxBalance(env)} (the balance can lag the call by minutes)`);
}

main().catch((err: unknown) => {
  if (err instanceof SpikeRefusal) {
    console.error(`refused (${err.code}): ${err.message}`);
    process.exit(2);
  }
  console.error(`spike failed: ${err instanceof Error ? err.name : 'error'}`);
  process.exit(1);
});
