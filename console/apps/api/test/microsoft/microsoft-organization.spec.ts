// One company on Microsoft Entra ID (E39.14, #1638), the adapter against the fake identity platform: the certificate the app signs in
// with, a domain as its tenant id, accounts of other tenants, and the refusals of a company's own rules told apart.
import { X509Certificate } from 'node:crypto';

import { OAuthClientError, codeChallengeS256, newCodeVerifier } from '../../src/oauth-client';
import { CERTIFICATE_DAYS, certificateView, createAppCertificate, parseAppCertificate } from '../../src/connections/microsoft/app-certificate';
import { MicrosoftConnectionAdapter } from '../../src/connections/microsoft/microsoft.adapter';
import { FakeGraph, type FakeAccount } from '../../src/connections/microsoft/testing/fake-graph';
import type { ProviderApp } from '../../src/connections/provider';

const OTHER = '11111111-2222-4333-8444-555555555555';

async function setup() {
  const fake = new FakeGraph();
  const adapter = new MicrosoftConnectionAdapter({ fetch: fake.fetch });
  const work = fake.addAccount({ email: 'person-a@org-alpha.example.test', kind: 'work' });
  const app = (over: Partial<ProviderApp> = {}): ProviderApp => ({ clientId: fake.clientId, clientSecret: fake.clientSecret, tenant: work.tenantId, redirectUri: 'https://console.example.test/api/connections/callback/microsoft', ...over });
  const exchange = (a: FakeAccount, over: Partial<ProviderApp> = {}) => {
    const verifier = newCodeVerifier();
    return adapter.exchangeCode({ app: app(over), code: fake.authorizeCode(a, { scopes: ['Mail.Read'], codeChallenge: codeChallengeS256(verifier) }), verifier });
  };
  return { fake, adapter, work, app, exchange };
}
const failure = (p: Promise<unknown>): Promise<OAuthClientError> => p.then(() => Promise.reject(new Error('did not fail')), (e: OAuthClientError) => e);

describe('the certificate', () => {
  it('is a self-signed certificate for one year that X.509 readers accept, and its view holds no private key', async () => {
    const now = Date.parse('2026-12-26T12:00:00Z');
    const c = await createAppCertificate(now);
    const x = new X509Certificate(c.certificatePem);
    expect(x.verify(x.publicKey)).toBe(true);
    expect(x.subject).toBe('CN=Hexactra');
    expect(Date.parse(x.validTo)).toBe(now + CERTIFICATE_DAYS * 86_400_000);
    const view = certificateView(c);
    expect(view.thumbprint).toMatch(/^[0-9A-F]{40}$/);
    expect(JSON.stringify(view)).not.toContain('PRIVATE KEY');
    expect(parseAppCertificate(JSON.stringify(c))).toEqual(c);
    expect(parseAppCertificate('not json')).toBeNull();
  });

  it('signs the exchange and the refresh in place of the secret, once it is uploaded', async () => {
    const { fake, adapter, work, app, exchange } = await setup();
    const certificate = await createAppCertificate(Date.now());
    const withCert = { clientSecret: '', certificate };
    expect((await failure(exchange(work, withCert))).kind).toBe('invalid_client');
    expect(await adapter.verifyCredential(app(withCert))).toBe('refused');
    fake.certificates.push(certificate.certificatePem);
    expect(await adapter.verifyCredential(app(withCert))).toBe('accepted');
    const t = await exchange(work, withCert);
    await adapter.refresh({ app: app(withCert), refreshToken: t.refreshToken! });
    const forms = fake.calls((r) => r.path.endsWith('/token')).map((r) => r.form!);
    expect(forms.every((f) => f.client_secret === undefined && f.client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer')).toBe(true);
    expect(new Set(forms.map((f) => f.client_assertion)).size).toBe(forms.length); // never the same assertion twice
  });

  it("the app test accepts it, and says when Entra does not know it", async () => {
    const { fake, adapter, app } = await setup();
    const certificate = await createAppCertificate(Date.now());
    const check = async () => (await adapter.diagnoseApp({ app: app({ clientSecret: '', certificate }), publicOrigin: null, signal: new AbortController().signal })).find((s) => s.id === 'client_check');
    expect(await check()).toMatchObject({ status: 'fail', code: 'APP_CREDENTIALS_REFUSED' });
    fake.certificates.push(certificate.certificatePem);
    expect(await check()).toMatchObject({ status: 'pass' });
  });
});

describe('one organization', () => {
  it('reads a domain as its tenant id; an id and a kind of account stay as they are; an unknown domain is null', async () => {
    const { fake, adapter } = await setup();
    fake.domains.set('org-alpha.example.test', OTHER);
    fake.unknownTenants.add('nobody.example.test');
    expect(await adapter.resolveTenant('org-alpha.example.test')).toBe(OTHER);
    expect(await adapter.resolveTenant('nobody.example.test')).toBeNull();
    const before = fake.requests.length;
    expect(await adapter.resolveTenant(OTHER.toUpperCase())).toBe(OTHER);
    expect(await adapter.resolveTenant('common')).toBe('common');
    expect(fake.requests.length).toBe(before);
    fake.answer((r) => r.path.includes('openid-configuration'), () => new Response('busy', { status: 503 }));
    expect((await failure(adapter.resolveTenant('org-alpha.example.test'))).kind).toBe('unavailable');
  });

  it('refuses an account of another tenant even when Microsoft let it through; other settings accept every tenant', async () => {
    const { adapter, work, exchange } = await setup();
    await expect(exchange(work)).resolves.toMatchObject({ email: work.email });
    expect((await failure(exchange(work, { tenant: OTHER }))).oauthError).toBe('wrong_tenant');
    await expect(exchange(work, { tenant: 'common' })).resolves.toMatchObject({ email: work.email });
    expect(adapter.accountAllowed(work.tenantId.toUpperCase(), `${work.tenantId}:x`)).toBe(true);
    expect(adapter.accountAllowed(OTHER, `${work.tenantId}:x`)).toBe(false);
    expect(adapter.accountAllowed(null, `${work.tenantId}:x`)).toBe(true);
  });
});

describe("a company's rules", () => {
  it.each([
    [50020, 'wrong_tenant'],
    [50105, 'not_assigned'],
    [53003, 'blocked_by_policy'],
    [53000, 'blocked_by_policy'],
  ])('AADSTS%i is %s on the redirect and at the token endpoint, with no text from Microsoft', async (code, kind) => {
    const { fake, adapter, work, exchange } = await setup();
    expect(adapter.classifyAuthorizationError('access_denied', `AADSTS${code}: text`)).toBe(kind);
    fake.answer((r) => r.form?.grant_type === 'authorization_code', () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: `AADSTS${code} ${FakeGraph.CONTENT_MARKER}`, error_codes: [code] }), { status: 400 }));
    const e = await failure(exchange(work));
    expect(e.oauthError).toBe(kind);
    expect(`${e.message}${JSON.stringify(e)}`).not.toContain(FakeGraph.CONTENT_MARKER);
  });

  it('at a refresh, a policy block still means the saved grant is no good', async () => {
    const { fake, adapter, work, app, exchange } = await setup();
    const t = await exchange(work);
    fake.answer((r) => r.form?.grant_type === 'refresh_token', () => new Response(JSON.stringify({ error: 'invalid_grant', error_codes: [53003] }), { status: 400 }));
    expect((await failure(adapter.refresh({ app: app(), refreshToken: t.refreshToken! }))).kind).toBe('invalid_grant');
  });
});
