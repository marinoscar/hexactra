// The Microsoft provider (E39.4, #602): the sign-in adapter (`MicrosoftConnectionAdapter`) and the capability implementation
// (`MicrosoftCapabilityProvider`: mail, calendar, documents and contacts through Graph), registered by `MicrosoftConnectionsModule`.
import type { CalendarCapability, CapabilityContext, CapabilityProvider, ContactsCapability, DocumentsCapability, MailCapability } from '../capabilities';
import { GraphClient, type GraphClientOptions } from './graph-client';
import { MicrosoftCalendar } from './microsoft.calendar';
import { MicrosoftContacts } from './microsoft.contacts';
import type { ConnectionFilePort } from '../files/connection-file-port';
import { MicrosoftDocuments } from './microsoft.documents';
import { MicrosoftAttachments } from './microsoft.attachments';
import { MicrosoftFiles } from './microsoft.files';
import { MicrosoftFolders, MicrosoftMail, SendDedupe } from './microsoft.mail';

export class MicrosoftCapabilityProvider implements CapabilityProvider {
  readonly provider = 'microsoft' as const;
  private readonly shared: { folders: MicrosoftFolders; dedupe: SendDedupe };

  constructor(
    readonly graph: GraphClient,
    now: () => number = Date.now,
  ) {
    this.shared = { folders: new MicrosoftFolders(now), dedupe: new SendDedupe(now) };
  }

  mail(ctx: CapabilityContext): MailCapability {
    return new MicrosoftMail(this.graph, ctx, this.shared);
  }

  /** An Outlook attachment's bytes, streamed (E57.21). */
  mailAttachments(ctx: CapabilityContext): ConnectionFilePort {
    return new MicrosoftAttachments(this.graph, ctx);
  }

  calendar(ctx: CapabilityContext): CalendarCapability {
    return new MicrosoftCalendar(this.graph, ctx);
  }

  documents(ctx: CapabilityContext): DocumentsCapability {
    return new MicrosoftDocuments(this.graph, ctx);
  }

  /** The owner's Outlook contacts, read only (E39.12). */
  contacts(ctx: CapabilityContext): ContactsCapability {
    return new MicrosoftContacts(this.graph, ctx);
  }

  files(ctx: CapabilityContext): ConnectionFilePort {
    return new MicrosoftFiles(this.graph, ctx);
  }
}

export const createMicrosoftCapabilityProvider = (opts: GraphClientOptions & { now?: () => number }): MicrosoftCapabilityProvider => new MicrosoftCapabilityProvider(new GraphClient(opts), opts.now);
