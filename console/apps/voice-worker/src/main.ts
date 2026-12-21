// The voice worker's entry point (E64.9, #1512). Configuration from the environment only (README, "Configuration"):
//
//   HEXACTRA_VOICE_WORKER_KEY   optional: the key the console signs with. Normally unset: the console creates it in the shared
//                               volume (HEXACTRA_VOICE_KEY_DIR, default /var/lib/hexactra-voice) and the worker reads it there (#1593)
//   LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET   optional: a LiveKit project of the worker's own. Normally the console sends the
//                               project set on its Voice page with each call (#1591), and these stay empty.
//   PORT (8080), HOST (0.0.0.0), VOICE_WORKER_MAX_CALLS (4)
import { JsonLogger } from './log';
import { ensureAgentsLogger, LiveKitMedia } from './livekit/livekit-media';
import { createVoiceWorker } from './server';
import { workerKeySource } from './worker-key';

const logger = new JsonLogger();
// The agents library's logger, before any call builds a session (#1605).
ensureAgentsLogger();
// From the environment, or from the key file the console creates in the shared volume (#1593): nothing to set by hand.
const key = workerKeySource(process.env);
if (!key()) logger.log('warn', 'worker_key_waiting', {});
const lk = { url: (process.env.LIVEKIT_URL ?? '').trim(), apiKey: (process.env.LIVEKIT_API_KEY ?? '').trim(), apiSecret: (process.env.LIVEKIT_API_SECRET ?? '').trim() };
const media = new LiveKitMedia(lk.url && lk.apiKey && lk.apiSecret ? lk : null, logger);
const maxCalls = Number(process.env.VOICE_WORKER_MAX_CALLS ?? '4');
const worker = createVoiceWorker({ media, key, logger, maxCalls: Number.isInteger(maxCalls) && maxCalls > 0 ? maxCalls : 4 });
const port = Number(process.env.PORT ?? '8080');
worker.server.listen(port, process.env.HOST ?? '0.0.0.0', () => logger.log('info', 'worker_listening', { port, livekit: media.ready() }));

const stop = () => {
  logger.log('info', 'worker_stopping', { calls: worker.calls.size });
  void worker.close().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
