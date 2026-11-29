// The nginx overlay of agent files (E57.4, #1137): infra/nginx/app.d/locations/files.conf, pinned statically. That nginx accepts the
// composed configuration is checked by test/nginx-mcp-overlay.spec.ts (`nginx -t` over the whole directory), and that 500 MB really
// streams through it by test/agent-files-streaming.db.spec.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const NGINX_DIR = join(__dirname, '..', '..', '..', 'infra', 'nginx');
const strip = (s: string) => s.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
const conf = strip(readFileSync(join(NGINX_DIR, 'app.d', 'locations', 'files.conf'), 'utf8'));
const block = (head: string) => {
  const start = conf.indexOf(head);
  expect(start).toBeGreaterThanOrEqual(0);
  return conf.slice(start, conf.indexOf('}', start));
};

describe('the nginx overlay of /api/files (E57.4)', () => {
  it('the upload: an exact location, room for the largest file, the body passed on as it arrives', () => {
    const upload = block('location = /api/files {');
    const mb = Number(/client_max_body_size (\d+)m;/.exec(upload)?.[1]);
    // The largest file an administrator can allow is 500 MB (`FILES_MAX_FILE_MB`); the multipart framing needs a little more.
    expect(mb).toBeGreaterThan(500);
    expect(mb).toBeLessThanOrEqual(520);
    expect(upload).toMatch(/proxy_request_buffering off;/);
    expect(Number(/proxy_read_timeout (\d+)s;/.exec(upload)?.[1])).toBeGreaterThanOrEqual(300);
    expect(Number(/proxy_send_timeout (\d+)s;/.exec(upload)?.[1])).toBeGreaterThanOrEqual(300);
  });

  it('the download: streamed, never cached, and the token in its path is not logged', () => {
    const content = block('location /api/files/content/ {');
    expect(content).toMatch(/proxy_buffering off;/);
    expect(content).toMatch(/proxy_cache off;/);
    expect(content).toMatch(/access_log off;/);
  });

  it('adds no header of its own (the server-level security headers stay) and leaves the rest of the API alone', () => {
    expect(conf).not.toMatch(/add_header/);
    expect(conf.match(/location /g)).toHaveLength(2);
    expect(strip(readFileSync(join(NGINX_DIR, 'nginx.conf'), 'utf8'))).toMatch(/location \/api \{[\s\S]*?proxy_read_timeout 60s;/);
  });
});
