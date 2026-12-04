// Formatted mail (#1351): the HTML part of every message the agent sends or drafts (`mail_send`, `mail_draft`), from the body the model
// wrote, which is Markdown or plain text. The plain text stays the `text/plain` alternative; the adapters send both as
// `multipart/alternative` (Gmail, `google/mime.ts`) or the HTML as the body (Outlook).
//
// Small and dependency-free, like the MIME composer, and safe by construction:
//   * every character of the model's text is HTML-escaped. Raw HTML in a body is shown as text, never interpreted;
//   * a link is made only for `http:`, `https:` and `mailto:` addresses; anything else stays text;
//   * there are no images, scripts, styles sheets or remote resources (no tracking pixel can be written);
//   * styles are inline (mail clients drop `<style>`).
//
// Markdown supported: headings, paragraphs (a single newline is a line break, so plain text keeps its lines), bullet, numbered and task
// lists (nested by indent), block quotes, fenced code, horizontal rules, pipe tables, bold, italic, strikethrough, code, links, and bare
// URLs and email addresses.

/** The HTML part is left out (the message goes as plain text) above this size: the outgoing-mail limit is 2,000,000 characters. */
export const MAIL_HTML_MAX = 1_900_000;

const S = {
  body: "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#1f2328;max-width:720px;",
  p: "margin:0 0 12px 0;",
  h: [
    "font-size:22px;",
    "font-size:19px;",
    "font-size:17px;",
    "font-size:15px;",
    "font-size:14px;",
    "font-size:13px;color:#57606a;",
  ],
  hBase: "margin:18px 0 10px 0;font-weight:600;line-height:1.3;",
  list: "margin:0 0 12px 0;padding-left:24px;",
  li: "margin:0 0 4px 0;",
  quote:
    "margin:0 0 12px 0;padding:0 0 0 12px;border-left:3px solid #d0d7de;color:#57606a;",
  pre: "margin:0 0 12px 0;padding:12px;background:#f6f8fa;border-radius:6px;overflow-x:auto;font-family:SFMono-Regular,Consolas,'Liberation Mono',Menlo,monospace;font-size:13px;line-height:1.45;white-space:pre;",
  code: "padding:1px 4px;background:#eff1f3;border-radius:4px;font-family:SFMono-Regular,Consolas,'Liberation Mono',Menlo,monospace;font-size:13px;",
  hr: "border:0;border-top:1px solid #d0d7de;margin:16px 0;",
  table: "border-collapse:collapse;margin:0 0 12px 0;",
  th: "border:1px solid #d0d7de;padding:6px 10px;background:#f6f8fa;font-weight:600;",
  td: "border:1px solid #d0d7de;padding:6px 10px;",
  a: "color:#0969da;text-decoration:underline;",
};

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const SAFE_URL = /^(?:https?:\/\/[^\s<>"]+|mailto:[^\s<>"]+)$/i;

// ---------------------------------------------------------------------------------------------------------------------------
// Inline

/** Inline Markdown of one block's text, escaped. Pieces already rendered wait as \u0000n\u0000 placeholders until the end. */
function inline(text: string): string {
  const held: string[] = [];
  const hold = (html: string): string => `\u0000${held.push(html) - 1}\u0000`;
  let s = text;
  // Backslash escapes, then code spans: their text is literal.
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, (_m, c: string) =>
    hold(escapeHtml(c)),
  );
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _t, code: string) =>
    hold(`<code style="${S.code}">${escapeHtml(code.trim() || code)}</code>`),
  );
  // Links: [text](url) with an allowed address; any other address leaves the text and the address as text.
  s = s.replace(
    /\[([^\]\n]{1,1000})\]\(\s*<?([^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*)>?(?:\s+"[^"\n]*")?\s*\)/g,
    (m, label: string, url: string) =>
      SAFE_URL.test(url)
        ? hold(
            `<a href="${escapeHtml(url)}" style="${S.a}">${emphasis(escapeHtml(label))}</a>`,
          )
        : m,
  );
  // Autolinks: <https://..>, bare URLs and email addresses.
  s = s.replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/gi, (m, url: string) =>
    SAFE_URL.test(url) ? hold(link(url, url)) : m,
  );
  s = s.replace(/\bhttps?:\/\/[^\s<>"\u0000]+/gi, (m) => {
    let url = m;
    let tail = "";
    while (
      /[.,;:!?'*_~]$/.test(url) ||
      (url.endsWith(")") && count(url, "(") < count(url, ")"))
    ) {
      tail = url.slice(-1) + tail;
      url = url.slice(0, -1);
    }
    return (SAFE_URL.test(url) ? hold(link(url, url)) : url) + tail;
  });
  s = s.replace(
    /(^|[^\w.+-])([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![\w-])/g,
    (_m, pre: string, addr: string) => pre + hold(link(`mailto:${addr}`, addr)),
  );
  s = emphasis(escapeHtml(s));
  // Placeholders may nest (a link's label can hold a code span): restore until none is left.
  for (let i = 0; i < 4 && s.includes("\u0000"); i++)
    s = s.replace(
      /\u0000(\d+)\u0000/g,
      (_m, n: string) => held[Number(n)] ?? "",
    );
  return s;
}

const count = (s: string, c: string): number => s.split(c).length - 1;
const link = (href: string, label: string): string =>
  `<a href="${escapeHtml(href)}" style="${S.a}">${escapeHtml(label)}</a>`;

/** Bold, italic and strikethrough over escaped text. */
function emphasis(s: string): string {
  return s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1<strong>$2</strong>")
    .replace(/(^|[^*\w])\*(?=[^\s*])([\s\S]*?[^\s*])\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=[^\s_])([\s\S]*?[^\s_])_(?!\w)/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
}

// ---------------------------------------------------------------------------------------------------------------------------
// Blocks

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)\s*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

const isTableStart = (lines: string[], i: number): boolean =>
  lines[i]!.includes("|") &&
  i + 1 < lines.length &&
  lines[i + 1]!.includes("-") &&
  TABLE_SEP.test(lines[i + 1]!) &&
  cells(lines[i]!).length === cells(lines[i + 1]!).length;

/** A line that starts a block of its own (ends a paragraph). */
const startsBlock = (lines: string[], i: number): boolean => {
  const l = lines[i]!;
  return (
    FENCE.test(l) ||
    HEADING.test(l) ||
    RULE.test(l) ||
    QUOTE.test(l) ||
    ITEM.test(l) ||
    isTableStart(lines, i)
  );
};

function cells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith("|")) r = r.slice(1);
  if (r.endsWith("|") && !r.endsWith("\\|")) r = r.slice(0, -1);
  return r.split(/(?<!\\)\|/).map((c) => c.trim());
}

/** The HTML of a run of lines. `tight`: a lone paragraph is not wrapped in `<p>` (a list item's text). */
function blocks(lines: string[], tight = false): string {
  const out: string[] = [];
  let paragraphs = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const code: string[] = [];
      i++;
      while (
        i < lines.length &&
        !new RegExp(`^ {0,3}${fence[1]![0]}{${fence[1]!.length},}\\s*$`).test(
          lines[i]!,
        )
      )
        code.push(lines[i++]!);
      i++;
      out.push(
        `<pre style="${S.pre}"><code>${escapeHtml(code.join("\n"))}</code></pre>`,
      );
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const n = heading[1]!.length;
      out.push(
        `<h${n} style="${S.hBase}${S.h[n - 1]}">${inline(heading[2]!)}</h${n}>`,
      );
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push(`<hr style="${S.hr}">`);
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (
        i < lines.length &&
        lines[i]!.trim() &&
        (QUOTE.test(lines[i]!) || !startsBlock(lines, i))
      )
        inner.push(lines[i++]!.replace(QUOTE, ""));
      out.push(`<blockquote style="${S.quote}">${blocks(inner)}</blockquote>`);
      continue;
    }
    if (isTableStart(lines, i)) {
      const head = cells(line);
      const align = cells(lines[i + 1]!).map((c) =>
        c.startsWith(":") && c.endsWith(":")
          ? "center"
          : c.endsWith(":")
            ? "right"
            : null,
      );
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|"))
        rows.push(cells(lines[i++]!));
      const cell = (tag: "th" | "td", text: string | undefined, k: number) =>
        `<${tag} style="${tag === "th" ? S.th : S.td}${align[k] ? `text-align:${align[k]};` : "text-align:left;"}">${inline((text ?? "").replace(/\\\|/g, "|"))}</${tag}>`;
      out.push(
        `<table style="${S.table}" cellpadding="0" cellspacing="0"><thead><tr>${head.map((h, k) => cell("th", h, k)).join("")}</tr></thead>` +
          `<tbody>${rows.map((r) => `<tr>${head.map((_h, k) => cell("td", r[k], k)).join("")}</tr>`).join("")}</tbody></table>`,
      );
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const r = list(lines, i);
      out.push(r.html);
      i = r.next;
      continue;
    }
    // A paragraph: its lines up to a blank line or another block, each line break kept.
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      (para.length === 0 || !startsBlock(lines, i))
    )
      para.push(lines[i++]!.trim());
    paragraphs++;
    out.push(`<p style="${S.p}">${para.map(inline).join("<br>\n")}</p>`);
  }
  if (tight && out.length === 1 && paragraphs === 1)
    return out[0]!.replace(/^<p[^>]*>|<\/p>$/g, "");
  if (tight)
    return out
      .join("")
      .replace(/<p style="[^"]*">([\s\S]*?)<\/p>(?=<(?:ul|ol))/, "$1");
  return out.join("\n");
}

/** A list from line `start`: its items at the first item's indent; deeper lines belong to the item above. */
function list(lines: string[], start: number): { html: string; next: number } {
  const first = ITEM.exec(lines[start]!)!;
  const indent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const items: string[][] = [];
  let i = start;
  while (i < lines.length) {
    const l = lines[i]!;
    const m = ITEM.exec(l);
    if (m && m[1]!.length === indent && /\d/.test(m[2]!) === ordered) {
      items.push([m[3]!]);
      i++;
      continue;
    }
    if (m && m[1]!.length < indent) break;
    if (!l.trim()) {
      // A blank line ends the list unless the next line continues it (indented, or the next item).
      const nxt = lines[i + 1];
      const nm = nxt !== undefined ? ITEM.exec(nxt) : null;
      if (
        nxt !== undefined &&
        ((nm && nm[1]!.length === indent && /\d/.test(nm[2]!) === ordered) ||
          (/^\s+\S/.test(nxt) && leading(nxt) > indent))
      ) {
        items[items.length - 1]!.push("");
        i++;
        continue;
      }
      break;
    }
    if (leading(l) > indent || (m && m[1]!.length > indent)) {
      items[items.length - 1]!.push(l.slice(Math.min(leading(l), indent + 2)));
      i++;
      continue;
    }
    if (startsBlock(lines, i)) break;
    items[items.length - 1]!.push(l.trim()); // a lazy continuation of the item's text
    i++;
  }
  const startAt = ordered ? Number(first[2]!.slice(0, -1)) : 1;
  const tag = ordered ? "ol" : "ul";
  const lis = items.map((it) => {
    let head = it[0]!;
    let box = "";
    const task = /^\[([ xX])\]\s+(.*)$/.exec(head);
    if (task) {
      box = task[1] === " " ? "&#9744; " : "&#9745; ";
      head = task[2]!;
    }
    return `<li style="${S.li}">${box}${blocks([head, ...it.slice(1)], true)}</li>`;
  });
  return {
    html: `<${tag} style="${S.list}"${ordered && startAt !== 1 ? ` start="${startAt}"` : ""}>${lis.join("")}</${tag}>`,
    next: i,
  };
}

const leading = (l: string): number => l.length - l.trimStart().length;

// ---------------------------------------------------------------------------------------------------------------------------

/** The HTML document of a mail body written as Markdown or plain text. */
export function mailHtml(body: string): string {
  const lines = body
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .split("\n");
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>' +
    `<body style="margin:0;padding:0;"><div style="${S.body}">\n${blocks(lines)}\n</div></body></html>`
  );
}

/** The message body fields of an outgoing mail: the text as written and its HTML, unless the HTML would pass the limit. */
export function mailBodies(body: string): { text: string; html?: string } {
  const html = mailHtml(body);
  return html.length <= MAIL_HTML_MAX ? { text: body, html } : { text: body };
}
