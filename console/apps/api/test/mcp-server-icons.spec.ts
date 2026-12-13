// The server's icons in hosted MCP clients (#1482): `serverInfo.icons` and
// `websiteUrl` on revisions that define them, only for a public https
// console, and the files they point at exist in the web app.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MCP_VERSIONS, SUPPORTED_VERSIONS } from '../src/mcp/mcp.protocol';
import { MCP_SERVER_ICON_FILES, serverIdentity } from '../src/mcp/mcp.server-info';

const PUBLIC = 'https://hexactra.example.com';
const WEB_PUBLIC = join(__dirname, '..', '..', 'web', 'public');

describe('serverIdentity', () => {
  it.each(['2026-07-28', '2025-11-25'] as const)('%s: icons and websiteUrl on a public https console', (v) => {
    const id = serverIdentity('1.2.3', MCP_VERSIONS[v], `${PUBLIC}/`);
    expect(id).toEqual({
      name: 'hexactra-console',
      title: 'Hexactra',
      version: '1.2.3',
      websiteUrl: PUBLIC,
      icons: [
        { src: `${PUBLIC}/icons/icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
        { src: `${PUBLIC}/icons/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
        { src: `${PUBLIC}/favicon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
      ],
    });
  });

  it.each(['2025-06-18', '2025-03-26', '2024-11-05'] as const)('%s: the identity is unchanged (no icons, no websiteUrl)', (v) => {
    expect(serverIdentity('1.2.3', MCP_VERSIONS[v], PUBLIC)).toEqual({ name: 'hexactra-console', title: 'Hexactra', version: '1.2.3' });
  });

  it.each([undefined, '', 'http://hexactra.example.com', 'https://localhost:8443', 'https://192.168.1.20', 'https://console.lan', 'not a url'])(
    'no icons when APP_URL is %p',
    (appUrl) => {
      expect(serverIdentity('1.2.3', MCP_VERSIONS['2025-11-25'], appUrl)).toEqual({ name: 'hexactra-console', title: 'Hexactra', version: '1.2.3' });
    },
  );

  it('no icons without flags', () => {
    expect(serverIdentity('1.2.3', undefined, PUBLIC)).toEqual({ name: 'hexactra-console', title: 'Hexactra', version: '1.2.3' });
  });

  it('only revisions from 2025-11-25 on carry icons', () => {
    expect(SUPPORTED_VERSIONS.filter((v) => MCP_VERSIONS[v].serverIcons)).toEqual(['2026-07-28', '2025-11-25']);
  });

  it('every advertised icon is a file the web app serves', () => {
    for (const f of MCP_SERVER_ICON_FILES) expect(existsSync(join(WEB_PUBLIC, f.path))).toBe(true);
  });

  it('the web app serves a real favicon.ico (an ICO holding a PNG), and links it', () => {
    const ico = readFileSync(join(WEB_PUBLIC, 'favicon.ico'));
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 1]);
    const offset = ico.readUInt32LE(18);
    expect(ico.subarray(offset, offset + 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(readFileSync(join(WEB_PUBLIC, '..', 'index.html'), 'utf8')).toContain('href="/favicon.ico"');
  });
});
