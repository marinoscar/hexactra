// Keeps a download link's token out of the request log (E57.4, #1137). The platform's request logger and error filter print
// `METHOD request.url`, and the token is the last path segment of `GET /api/files/content/<token>`. It opens one file for 15
// minutes, so the URL the rest of the stack sees is rewritten for this path (the technique of src/secrets/secrets.log-redaction.ts).
// Fastify has routed the request and parsed its parameters by then, which is what the controller reads. Traces skip the path
// (`ignoreIncomingPaths` in src/instrumentation.ts) and the nginx location does not log it (infra/nginx/app.d/locations/files.conf).
import type { FastifyInstance } from 'fastify';

import { redactedFileContentUrl } from './agent-files.paths';

/** Registers the `onRequest` hook. Call before the app is initialised. */
export function registerFileLinkLogRedaction(fastify: FastifyInstance): void {
  fastify.addHook('onRequest', async (request) => {
    request.raw.url = redactedFileContentUrl(request.raw.url);
  });
}
