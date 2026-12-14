// The voice worker's entry point (E64.9, #1512). Configuration from the environment only (README, "Configuration"):
//
//   HEXACTRA_VOICE_WORKER_KEY   the key the console signs its requests with (its service credential `voice.engine_livekit`)
//   LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET   the LiveKit project
//   PORT (8080), HOST (0.0.0.0), VOICE_WORKER_MAX_CALLS (4)
import { JsonLogger } from './log';
import { LiveKitMedia } from './livekit/livekit-media';
import { createVoiceWorker } from './server';

const logger = new JsonLogger();
const key = (process.env.HEXACTRA_VOICE_WORKER_KEY ?? '').trim();
if (key.length < 16) {
  logger.log('error', 'worker_key_missing', {});
  process.exit(1);
}
const lk = { url: (process.env.LIVEKIT_URL ?? '').trim(), apiKey: (process.env.LIVEKIT_API_KEY ?? '').trim(), apiSecret: (process.env.LIVEKIT_API_SECRET ?? '').trim() };
const media = new LiveKitMedia(lk.url && lk.apiKey && lk.apiSecret ? lk : null, logger);
const maxCalls = Number(process.env.VOICE_WORKER_MAX_CALLS ?? '4');
const worker = createVoiceWorker({ media, key: Buffer.from(key, 'utf8'), logger, maxCalls: Number.isInteger(maxCalls) && maxCalls > 0 ? maxCalls : 4 });
const port = Number(process.env.PORT ?? '8080');
worker.server.listen(port, process.env.HOST ?? '0.0.0.0', () => logger.log('info', 'worker_listening', { port, livekit: media.ready() }));

const stop = () => {
  logger.log('info', 'worker_stopping', { calls: worker.calls.size });
  void worker.close().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
