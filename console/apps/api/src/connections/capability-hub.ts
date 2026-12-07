// The provider-neutral front door of the capability interfaces (E39.3, #601). `hub.mail(ctx)`, `hub.calendar(ctx)`,
// `hub.documents(ctx)` and `hub.contacts(ctx)` return objects bound to one connection; the provider is resolved from the connection (a Google account
// gets the Google adapter, a Microsoft one the Microsoft adapter). Every method call goes through the same steps, so no adapter
// and no caller can skip one:
//
//   1. the caller's signal is checked;
//   2. the connection is read NOW (its status, switches and grants may have changed since the caller chose it): paused and
//      needs-reconnect accounts fail with their typed error;
//   3. the capability gate: a capability that is off is CAPABILITY_OFF, one the provider did not grant is PERMISSION_MISSING.
//      Both happen BEFORE any network request;
//   4. the arguments are validated against the method's schema (INVALID_INPUT, with paths and never values) and checked against
//      the limits;
//   5. the adapter runs with the validated arguments;
//   6. its result is validated against the result schema (no provider type or extra field gets out), the output limits are
//      applied (`truncated`), and the use is recorded;
//   7. any failure becomes a `CapabilityError`: the token service's `ConnectionError` is translated, an unknown exception is a
//      PROVIDER_ERROR with no message copied.
//
// A file's bytes take the same steps through `hub.files(ctx)` (E57.19, the connection file port): the result is a stream, so step 6 is
// the port's guard (size cap, closed codes) instead of a result schema.
//
// It has no Nest or Prisma dependency: `ConnectionCapabilities` (connection-capabilities.service.ts) wires the database lookup,
// and tests build one over `InMemoryConnections` (connections/testing/).
import type { z } from 'zod';

import {
  CAPABILITY_METHODS,
  CapabilityError,
  capabilitiesNeeded,
  checkInputLimits,
  limitResult,
  resolveLimits,
  type CalendarCapability,
  type CapabilityContext,
  type ContactsCapability,
  type CapabilityLimits,
  type CapabilityProvider,
  type CapabilityService,
  type ConnectionContext,
  type DocumentsCapability,
  type MailCapability,
  type MethodSpec,
} from './capabilities';
import type { CapabilityProviderRegistry } from './capability-provider.registry';
import type { Capability, ConnectionProviderId } from './connections.constants';
import { ConnectionError } from './connections.errors';
import { FILE_EXPORT_FORMATS, type ConnectionFileContent, type ConnectionFilePort, type FileRef, type GetFileOptions, type PutFileInput, type PutFileResult } from './files/connection-file-port';

/** The connection as the hub needs it: what the owner switched on and what the provider granted. */
export interface CapabilityConnection {
  id: string;
  userId: string;
  provider: ConnectionProviderId;
  label: string;
  accountEmail: string;
  /** The provider's stable account id, when the lookup has it. */
  accountId?: string;
  /** The switches that are on. */
  capabilities: Capability[];
  /** What the provider granted. */
  granted: Capability[];
  /** E58.4: the Drive permission (`driveScopeOf`); absent: narrow at Google. */
  driveScope?: 'narrow' | 'full';
  status: 'active' | 'paused' | 'needs_reconnect' | 'revoked';
  statusReason: string | null;
}

export interface CapabilityHubDeps {
  /** The connection for this caller, or null (also when it is another user's). */
  lookup(ctx: ConnectionContext): Promise<CapabilityConnection | null>;
  providers: CapabilityProviderRegistry;
  /** Records a successful use ("last used" on the page). */
  markUsed?(userId: string, connectionId: string): Promise<void>;
  limits?: Partial<CapabilityLimits>;
}

const issuePaths = (error: z.ZodError): string[] => [...new Set(error.issues.map((i) => i.path.join('.') || '(root)'))].slice(0, 20);

/** Whatever an adapter or the token service threw, as the one error callers handle. Never copies a message. */
export function toCapabilityError(e: unknown, ctx: { signal?: AbortSignal }): CapabilityError {
  if (e instanceof CapabilityError) return e;
  if (e instanceof ConnectionError) {
    const label = typeof e.details?.label === 'string' ? e.details.label : undefined;
    switch (e.code) {
      case 'CONNECTION_NEEDS_RECONNECT':
        return new CapabilityError('CONNECTION_NEEDS_RECONNECT', { label, reason: typeof e.details?.reason === 'string' ? e.details.reason : undefined });
      case 'CONNECTION_PAUSED':
        return new CapabilityError('CONNECTION_PAUSED', { label });
      case 'CONNECTION_NOT_FOUND':
        return new CapabilityError('CONNECTION_NOT_FOUND');
      case 'CONNECTION_UNAVAILABLE':
        return new CapabilityError('PROVIDER_ERROR', { status: 503, reason: typeof e.details?.reason === 'string' ? e.details.reason : 'unavailable' });
      default:
        return new CapabilityError('PROVIDER_ERROR', { status: 0, reason: e.code });
    }
  }
  if (ctx.signal?.aborted || (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError'))) return new CapabilityError('ABORTED');
  return new CapabilityError('PROVIDER_ERROR', { status: 0 });
}

export class CapabilityHub {
  readonly limits: CapabilityLimits;

  constructor(private readonly deps: CapabilityHubDeps) {
    this.limits = resolveLimits(deps.limits);
  }

  mail(ctx: ConnectionContext): MailCapability {
    return this.bind<MailCapability>('mail', ctx);
  }

  calendar(ctx: ConnectionContext): CalendarCapability {
    return this.bind<CalendarCapability>('calendar', ctx);
  }

  documents(ctx: ConnectionContext): DocumentsCapability {
    return this.bind<DocumentsCapability>('documents', ctx);
  }

  /** The owner's address book, read only (E39.12, #1473). */
  contacts(ctx: ConnectionContext): ContactsCapability {
    return this.bind<ContactsCapability>('contacts', ctx);
  }

  /**
   * The connection file port of one connection (E57.19): a file's bytes as a stream. The same steps as every other call, in the same
   * order (signal, the connection as it is now, the switch and the grant before any request, the arguments); the result is a stream,
   * so it is not validated against a schema: the port guards it (size cap, closed codes) and the hub maps whatever the call threw.
   * `getFile` is a read (`docs_read`), `putFile` a write (`docs_write`).
   */
  files(ctx: ConnectionContext): ConnectionFilePort {
    return {
      getFile: (ref: FileRef, opts?: GetFileOptions): Promise<ConnectionFileContent> =>
        this.transfer(ctx, 'docs_read', 'getFile', (port) => {
          if (!ref || typeof ref.id !== 'string' || ref.id.length < 1 || ref.id.length > 2048 || (ref.parent !== undefined && (typeof ref.parent !== 'string' || ref.parent.length < 1 || ref.parent.length > 2048))) throw new CapabilityError('INVALID_INPUT', { issues: ['ref'] });
          if (opts?.exportAs !== undefined && !(FILE_EXPORT_FORMATS as readonly string[]).includes(opts.exportAs)) throw new CapabilityError('INVALID_INPUT', { issues: ['exportAs'] });
          return port.getFile({ id: ref.id, ...(ref.parent !== undefined ? { parent: ref.parent } : {}) }, opts?.exportAs !== undefined ? { exportAs: opts.exportAs } : {});
        }),
      putFile: (input: PutFileInput): Promise<PutFileResult> =>
        this.transfer(ctx, 'docs_write', 'putFile', (port) => {
          const bad = !input || typeof input.name !== 'string' || input.name.length < 1 || input.name.length > 255 || typeof input.contentType !== 'string' || !Number.isSafeInteger(input.size) || input.size < 0 || !input.stream;
          if (bad) throw new CapabilityError('INVALID_INPUT', { issues: ['input'] });
          if (port.limits().maxPutBytes <= 0) throw new CapabilityError('NOT_SUPPORTED', { reason: 'OPERATION' });
          if (input.size > port.limits().maxPutBytes) throw new CapabilityError('TOO_LARGE', { reason: 'FILE_BYTES' });
          return port.putFile(input);
        }),
      // The limits of the hub: a caller can read them without a connection. An adapter may be stricter in what it streams.
      limits: () => ({ maxGetBytes: this.limits.fileGetBytes, maxPutBytes: this.limits.fileUploadBytes, resumable: false }),
    };
  }

  /**
   * A mail attachment's bytes as a stream (E57.21): the connection file port of the account's mail, with `FileRef`
   * `{ id: attachmentId, parent: messageId }`. The same steps as `files`; reading needs `mail_read`. There is no put (an attachment is
   * sent with a message), so `putFile` is NOT_SUPPORTED.
   */
  attachments(ctx: ConnectionContext): ConnectionFilePort {
    return {
      getFile: (ref: FileRef, opts?: GetFileOptions): Promise<ConnectionFileContent> =>
        this.transfer(
          ctx,
          'mail_read',
          'getFile',
          (port) => {
            if (!ref || typeof ref.id !== 'string' || ref.id.length < 1 || ref.id.length > 2048 || (ref.parent !== undefined && (typeof ref.parent !== 'string' || ref.parent.length < 1 || ref.parent.length > 2048))) throw new CapabilityError('INVALID_INPUT', { issues: ['ref'] });
            if (opts?.exportAs !== undefined && !(FILE_EXPORT_FORMATS as readonly string[]).includes(opts.exportAs)) throw new CapabilityError('INVALID_INPUT', { issues: ['exportAs'] });
            return port.getFile({ id: ref.id, ...(ref.parent !== undefined ? { parent: ref.parent } : {}) }, opts?.exportAs !== undefined ? { exportAs: opts.exportAs } : {});
          },
          (provider, cctx) => provider?.mailAttachments?.(cctx),
        ),
      putFile: async (): Promise<PutFileResult> => {
        throw new CapabilityError('NOT_SUPPORTED', { reason: 'OPERATION' });
      },
      limits: () => ({ maxGetBytes: this.limits.fileGetBytes, maxPutBytes: 0, resumable: false }),
    };
  }

  private async transfer<T>(
    ctx: ConnectionContext,
    capability: Capability,
    method: 'getFile' | 'putFile',
    run: (port: ConnectionFilePort) => Promise<T>,
    pick: (provider: CapabilityProvider | undefined, cctx: CapabilityContext) => ConnectionFilePort | undefined = (provider, cctx) => provider?.files?.(cctx),
  ): Promise<T> {
    try {
      const { conn, cctx, provider } = await this.gate(ctx, [capability]);
      const port = pick(provider, cctx);
      if (!port || typeof port[method] !== 'function') throw new CapabilityError('NOT_SUPPORTED', { reason: provider ? 'OPERATION' : 'PROVIDER' });
      const result = await run(port);
      await this.deps.markUsed?.(ctx.userId, conn.id).catch(() => undefined);
      return result;
    } catch (e) {
      throw toCapabilityError(e, ctx);
    }
  }

  /** Steps 1 to 3: the signal, the connection as it is now, the switches and the grants. Before any network request. */
  private async gate(ctx: ConnectionContext, needed: readonly Capability[]): Promise<{ conn: CapabilityConnection; cctx: CapabilityContext; provider: CapabilityProvider | undefined }> {
    if (ctx.signal?.aborted) throw new CapabilityError('ABORTED');
    const conn = await this.deps.lookup(ctx);
    if (!conn) throw new CapabilityError('CONNECTION_NOT_FOUND');
    if (conn.status === 'paused') throw new CapabilityError('CONNECTION_PAUSED', { label: conn.label });
    if (conn.status !== 'active') throw new CapabilityError('CONNECTION_NEEDS_RECONNECT', { label: conn.label, reason: conn.statusReason ?? 'NEEDS_RECONNECT' });
    // The gate, before any request: the switches first (the owner's decision), then the grants (the provider's).
    for (const capability of needed) if (!conn.capabilities.includes(capability)) throw new CapabilityError('CAPABILITY_OFF', { capability, label: conn.label });
    for (const capability of needed) if (!conn.granted.includes(capability)) throw new CapabilityError('PERMISSION_MISSING', { capability, label: conn.label, reason: 'SCOPE' });
    const cctx: CapabilityContext = { ...ctx, limits: this.limits, connection: { provider: conn.provider, label: conn.label, accountEmail: conn.accountEmail, capabilities: conn.capabilities, accountId: conn.accountId, ...(conn.driveScope ? { driveScope: conn.driveScope } : {}) } };
    return { conn, cctx, provider: this.deps.providers.get(conn.provider) };
  }

  private bind<T>(service: CapabilityService, ctx: ConnectionContext): T {
    const out: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(CAPABILITY_METHODS[service] as Record<string, MethodSpec>)) {
      out[name] = (...args: unknown[]) => this.call(service, name, spec, ctx, args);
    }
    return out as T;
  }

  private async call(service: CapabilityService, method: string, spec: MethodSpec, ctx: ConnectionContext, args: unknown[]): Promise<unknown> {
    try {
      const { cctx, provider } = await this.gate(ctx, capabilitiesNeeded(spec, args));

      const parsed = spec.args.safeParse(args);
      if (!parsed.success) throw new CapabilityError('INVALID_INPUT', { issues: issuePaths(parsed.error) });
      checkInputLimits(service, method, parsed.data, this.limits);

      const impl = provider?.[service]?.(cctx) as Record<string, (...a: unknown[]) => Promise<unknown>> | undefined;
      const fn = impl?.[method];
      if (!fn) throw new CapabilityError('NOT_SUPPORTED', { reason: provider ? 'OPERATION' : 'PROVIDER' });

      const raw = await fn.apply(impl, parsed.data);
      const checked = spec.result.safeParse(raw);
      if (!checked.success) throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE' });
      const result = limitResult(service, method, checked.data, this.limits);
      await this.deps.markUsed?.(ctx.userId, ctx.connectionId).catch(() => undefined);
      return result;
    } catch (e) {
      throw toCapabilityError(e, ctx);
    }
  }
}
