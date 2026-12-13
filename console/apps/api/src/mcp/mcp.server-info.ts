// The server's identity in `initialize` and in 2026-07-28 `_meta` (#1482):
// `name`, `title` and `version` on every revision; `websiteUrl` and the
// console's own icons on revisions that define them (2025-11-25 and later),
// so a hosted client (Claude, ChatGPT, VS Code) can show the Hexactra mark.
//
// The icons are the web app's own files, served from the console's origin
// (`APP_URL`). They are offered only when that origin is a public https
// address: the spec asks clients to fetch only https icons, and a client on
// the internet cannot reach a private host anyway. Otherwise the identity is
// exactly what it was before the icons existed.
import type { McpVersionFlags } from './mcp.protocol';
import { isPublicHttpsUrl } from './mcp.public-url';

export interface McpIcon {
  src: string;
  mimeType: string;
  sizes: string[];
}

export interface McpServerIdentity {
  name: string;
  title: string;
  version: string;
  websiteUrl?: string;
  icons?: McpIcon[];
}

/** The web app's icon files (`console/apps/web/public`), best first for a client that takes the first it can render. */
export const MCP_SERVER_ICON_FILES: readonly { path: string; mimeType: string; sizes: string[] }[] = [
  { path: '/icons/icon-192.png', mimeType: 'image/png', sizes: ['192x192'] },
  { path: '/icons/icon-512.png', mimeType: 'image/png', sizes: ['512x512'] },
  { path: '/favicon.svg', mimeType: 'image/svg+xml', sizes: ['any'] },
];

/** The server's identity for one revision; `appUrl` is the console's public origin (`APP_URL`). */
export function serverIdentity(version: string, flags: Pick<McpVersionFlags, 'serverIcons'> | undefined, appUrl: string | undefined): McpServerIdentity {
  const base: McpServerIdentity = { name: 'hexactra-console', title: 'Hexactra', version };
  if (!flags?.serverIcons || !isPublicHttpsUrl(appUrl)) return base;
  const origin = new URL(appUrl as string).origin;
  return {
    ...base,
    websiteUrl: origin,
    icons: MCP_SERVER_ICON_FILES.map((f) => ({ src: `${origin}${f.path}`, mimeType: f.mimeType, sizes: [...f.sizes] })),
  };
}
