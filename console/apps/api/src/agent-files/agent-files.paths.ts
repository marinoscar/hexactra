// The path a download link points at (E57.4, #1137). In its own file so that the tracing setup (src/instrumentation.ts) can
// name it without loading the controller.

/** Where a file's bytes are served. The signed token is the last path segment. */
export const FILE_CONTENT_PATH_PREFIX = '/api/files/content/';

/** The URL as logs should see it: the token of a download link is a credential for 15 minutes, so it is left out. */
export function redactedFileContentUrl(url: string | undefined): string | undefined {
  if (!url || !url.startsWith(FILE_CONTENT_PATH_PREFIX)) return url;
  return `${FILE_CONTENT_PATH_PREFIX}redacted`;
}
