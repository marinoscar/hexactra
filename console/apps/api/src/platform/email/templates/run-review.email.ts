// The weekly run review (E59.7, #1298): the top findings of last week's runs, each with its one-line fix, and a link to the review page.
// Raised by the weekly job through the notifications slice (`runs.weekly_review`). Texts are computed by deterministic rules from
// server-recorded facts; the task names and sites in them are the owner's own. Every interpolation goes through the escaping `html` tag,
// and the subject carries no user text.
import {
  SafeHtml,
  TRANSACTIONAL_EMAIL_HEADERS,
  html,
  plainText,
  renderLayout,
  resolveEmailRenderContext,
  type EmailRenderContext,
  type RenderedEmail,
} from '@marinoscar/platform-api/email';

export interface RunReviewEmailData {
  /** The reviewed week's Monday, YYYY-MM-DD. */
  weekStart: string;
  /** "Weekly run review: 3 things to fix". */
  title: string;
  /** One line per top finding: what happened and its fix. */
  lines: string[];
  /** Absolute URL of the review page; the layout omits the button without it. */
  reviewUrl?: string;
  /** An optional paragraph a model wrote from the computed facts only. */
  summary?: string | null;
}

export function runReviewEmail(data: RunReviewEmailData, ctx?: EmailRenderContext): RenderedEmail {
  const context = resolveEmailRenderContext(ctx);
  const intro = `Your runs of the week of ${data.weekStart}.`;
  const items = data.lines.map((l) => html`<li style="margin:0 0 8px 0;">${l}</li>`);
  const bodyHtml = html`<p style="margin:0 0 16px 0;">${intro}</p>
    <ol style="margin:0 0 16px 0;padding-left:20px;">${SafeHtml.unsafeFromTrustedString(items.map((i) => i.toString()).join(''))}</ol>
    ${data.summary ? html`<p style="margin:0;color:#555;">${data.summary}</p>` : SafeHtml.EMPTY}`;
  return {
    subject: `Your weekly run review on ${context.appName}`,
    html: renderLayout({ title: data.title, previewText: data.lines[0] ?? intro, bodyHtml, ctaLabel: data.reviewUrl ? 'Open the review' : undefined, ctaUrl: data.reviewUrl }, context),
    text: plainText(
      { title: data.title, lines: [intro, ...data.lines.map((l, i) => `${i + 1}. ${l}`), ...(data.summary ? [data.summary] : [])], ctaLabel: data.reviewUrl ? 'Open the review' : undefined, ctaUrl: data.reviewUrl },
      context,
    ),
    headers: { ...TRANSACTIONAL_EMAIL_HEADERS },
  };
}
