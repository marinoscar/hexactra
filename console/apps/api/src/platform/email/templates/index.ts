import type { EmailTemplate, EmailTemplateEntry } from '@marinoscar/platform-api/email';

import { orgInvitationEmail, type OrgInvitationEmailData } from './org-invitation.email';
import { questionAskedEmail, type QuestionAskedEmailData } from './question-asked.email';
import { runNeedsYouEmail, type RunNeedsYouEmailData } from './run-needs-you.email';
import { runReportEmail, type RunReportEmailData } from './run-report.email';
import { deliveryNoticeEmail, type DeliveryNoticeEmailData } from './delivery-notice.email';
import { runReviewEmail, type RunReviewEmailData } from './run-review.email';

// =============================================================================
// Email templates this app owns the words of
// =============================================================================
//
// `org-invitation` (the identity slice's organization invitation: the platform
// ships the other nine) and Hexactra's run, question and delivery emails. A
// template name is a stable id: notification events map to it. The typed data
// map below is what makes `renderEmailTemplate('run-report', data)` check its data.
// Registered by the email slice (`../email.slice.ts`) at import time, never
// from `onModuleInit`.
// =============================================================================

declare module '@marinoscar/platform-api/email' {
  interface EmailTemplateDataMap {
    'org-invitation': OrgInvitationEmailData;
    'run-needs-you': RunNeedsYouEmailData;
    'question-asked': QuestionAskedEmailData;
    'run-report': RunReportEmailData;
    'delivery-notice': DeliveryNoticeEmailData;
    'run-review': RunReviewEmailData;
  }
}

/** The templates the email slice registers, after the platform's nine. */
export const EMAIL_SLICE_TEMPLATES: readonly EmailTemplateEntry[] = [
  { name: 'org-invitation', render: orgInvitationEmail as EmailTemplate<never>, registrant: 'identity' },
  { name: 'run-needs-you', render: runNeedsYouEmail as EmailTemplate<never>, registrant: 'runs' },
  { name: 'question-asked', render: questionAskedEmail as EmailTemplate<never>, registrant: 'questions' },
  { name: 'run-report', render: runReportEmail as EmailTemplate<never>, registrant: 'deliveries' },
  { name: 'delivery-notice', render: deliveryNoticeEmail as EmailTemplate<never>, registrant: 'deliveries' },
  { name: 'run-review', render: runReviewEmail as EmailTemplate<never>, registrant: 'runs' },
];

export { orgInvitationEmail };
export type { OrgInvitationEmailData };
