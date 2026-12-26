// The certificate the deployment's Microsoft app signs in with instead of a client secret (E39.14, #1638): many companies forbid client
// secrets. The console makes the key and a self-signed certificate (Entra trusts the uploaded certificate itself, no chain); the
// administrator uploads the public part. The private key is only ever in the credential store and, at a token request, in memory.
//
// Node has no X.509 writer, so the few DER structures of a certificate with no extensions are written here; `X509Certificate`
// reads the result back before it is used (a malformed one never leaves this file).
import { X509Certificate, constants, createHash, generateKeyPair, randomBytes, randomUUID, sign } from 'node:crypto';
import { promisify } from 'node:util';

/** One year: what company policies usually accept at most. Doctor warns 30 days before. */
export const CERTIFICATE_DAYS = 365;
const DAY_MS = 86_400_000;
const ASSERTION_TTL_S = 300;

/** What is stored (JSON, encrypted). */
export interface AppCertificate {
  privateKeyPem: string;
  certificatePem: string;
}

/** What an administrator sees: the public part only. */
export interface AppCertificateView {
  /** SHA-1 of the certificate, upper-case hex: what the Entra admin center lists as "Thumbprint". */
  thumbprint: string;
  expiresAt: string;
  /** The public certificate to upload. */
  pem: string;
}

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const length: number[] = [];
  for (let n = body.length; n > 0; n >>= 8) length.unshift(n & 0xff);
  return Buffer.concat([Buffer.from([tag, 0x80 | length.length, ...length]), body]);
};
const SEQUENCE = 0x30;
/** sha256WithRSAEncryption (1.2.840.113549.1.1.11), with its NULL parameters. */
const RSA_SHA256 = der(SEQUENCE, der(0x06, Buffer.from('2a864886f70d01010b', 'hex')), der(0x05));
/** UTCTime: two-digit years, right until 2049. */
const utcTime = (ms: number): Buffer => der(0x17, Buffer.from(`${new Date(ms).toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`, 'ascii'));
/** A name with one common name (2.5.4.3). */
const nameOf = (cn: string): Buffer => der(SEQUENCE, der(0x31, der(SEQUENCE, der(0x06, Buffer.from('550403', 'hex')), der(0x0c, Buffer.from(cn, 'utf8')))));

export async function createAppCertificate(now: number, commonName = 'Hexactra'): Promise<AppCertificate> {
  const { publicKey, privateKey } = await promisify(generateKeyPair)('rsa', { modulusLength: 2048 });
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x40; // positive, and no leading zero byte
  const name = nameOf(commonName);
  const tbs = der(
    SEQUENCE,
    der(0xa0, der(0x02, Buffer.from([2]))), // v3
    der(0x02, serial),
    RSA_SHA256,
    name,
    der(SEQUENCE, utcTime(now - 5 * 60_000), utcTime(now + CERTIFICATE_DAYS * DAY_MS)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const raw = der(SEQUENCE, tbs, RSA_SHA256, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
  const certificate = new X509Certificate(raw);
  if (!certificate.verify(publicKey)) throw new Error('certificate_invalid');
  return { privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), certificatePem: certificate.toString() };
}

/** The stored JSON back; null when it is not one. */
export function parseAppCertificate(stored: string | null): AppCertificate | null {
  if (!stored) return null;
  try {
    const v = JSON.parse(stored) as Partial<AppCertificate> | null;
    return typeof v?.privateKeyPem === 'string' && typeof v.certificatePem === 'string' ? { privateKeyPem: v.privateKeyPem, certificatePem: v.certificatePem } : null;
  } catch {
    return null;
  }
}

export function certificateView(c: AppCertificate): AppCertificateView {
  const x = new X509Certificate(c.certificatePem);
  return { thumbprint: x.fingerprint.replace(/:/g, ''), expiresAt: new Date(x.validTo).toISOString(), pem: c.certificatePem };
}

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');

/** The signed statement that replaces the client secret at the token endpoint (RFC 7523; PS256 and `x5t#S256`, as Microsoft documents). */
export function clientAssertion(c: AppCertificate, clientId: string, audience: string, now: number): string {
  const at = Math.floor(now / 1000);
  const thumbprint = createHash('sha256').update(new X509Certificate(c.certificatePem).raw).digest('base64url');
  const head = `${b64({ alg: 'PS256', typ: 'JWT', 'x5t#S256': thumbprint })}.${b64({ aud: audience, iss: clientId, sub: clientId, jti: randomUUID(), iat: at, nbf: at, exp: at + ASSERTION_TTL_S })}`;
  const signature = sign('sha256', Buffer.from(head), { key: c.privateKeyPem, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST });
  return `${head}.${signature.toString('base64url')}`;
}

/** How the app proves itself at the token endpoint: its certificate when it has one, else its secret. */
export function clientAuthentication(app: { clientId: string; clientSecret: string; certificate?: AppCertificate | null }, tokenEndpoint: string, now: number): Record<string, string> {
  if (!app.certificate) return { client_id: app.clientId, client_secret: app.clientSecret };
  return { client_id: app.clientId, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: clientAssertion(app.certificate, app.clientId, tokenEndpoint, now) };
}
