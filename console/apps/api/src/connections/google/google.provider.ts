import type { CalendarCapability, CapabilityContext, CapabilityProvider, ContactsCapability, DocumentsCapability, MailCapability } from '../capabilities';
import { GoogleContacts } from './google-contacts';
import { GoogleCalendar } from './google-calendar';
import type { ConnectionFilePort } from '../files/connection-file-port';
import { GoogleDocuments } from './google-docs';
import { GoogleFiles } from './google-files';
import { GoogleHttp, type TokenSource } from './google-http';
import { GoogleMail } from './gmail';
import { GmailAttachments } from './gmail-attachments';

/** Google's implementation of the neutral capability interfaces: Gmail, Calendar, Drive, Docs and Sheets, and Contacts (People API). */
export class GoogleCapabilityProvider implements CapabilityProvider {
  readonly provider = 'google' as const;

  constructor(
    private readonly http: GoogleHttp,
    private readonly tokens: TokenSource,
  ) {}

  mail(ctx: CapabilityContext): MailCapability {
    return new GoogleMail(ctx, this.http, this.tokens);
  }

  /** A Gmail attachment's bytes, streamed (E57.21). */
  mailAttachments(ctx: CapabilityContext): ConnectionFilePort {
    return new GmailAttachments(ctx, this.http, this.tokens);
  }

  calendar(ctx: CapabilityContext): CalendarCapability {
    return new GoogleCalendar(ctx, this.http, this.tokens);
  }

  documents(ctx: CapabilityContext): DocumentsCapability {
    return new GoogleDocuments(ctx, this.http, this.tokens);
  }

  /** The owner's contacts, read only (E39.12). */
  contacts(ctx: CapabilityContext): ContactsCapability {
    return new GoogleContacts(ctx, this.http, this.tokens);
  }

  files(ctx: CapabilityContext): ConnectionFilePort {
    return new GoogleFiles(ctx, this.http, this.tokens);
  }
}
