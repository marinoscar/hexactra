// Formatted mail (#1351): Markdown or plain text → safe inline-styled HTML.
import { composeMessage } from "../src/connections/google/mime";
import {
  MAIL_HTML_MAX,
  mailBodies,
  mailHtml,
} from "../src/connections/mail-format";

const inner = (body: string): string =>
  mailHtml(body).replace(
    /^[\s\S]*?<div style="[^"]*">\n|\n<\/div><\/body><\/html>$/g,
    "",
  );
const plain = (html: string): string => html.replace(/ style="[^"]*"/g, "");

describe("mailHtml: Markdown", () => {
  it("renders headings, emphasis, code and links", () => {
    const h = plain(
      inner(
        "# Title\n\n### Sub\n\nSome **bold**, *italic*, _also_, ~~gone~~ and `x < y`. See [the report](https://example.test/r?a=1&b=2).",
      ),
    );
    expect(h).toContain("<h1>Title</h1>");
    expect(h).toContain("<h3>Sub</h3>");
    expect(h).toContain(
      '<p>Some <strong>bold</strong>, <em>italic</em>, <em>also</em>, <del>gone</del> and <code>x &lt; y</code>. See <a href="https://example.test/r?a=1&amp;b=2">the report</a>.</p>',
    );
  });

  it("renders bullet, numbered, nested and task lists", () => {
    const h = plain(
      inner(
        "- one\n- two\n  - two.a\n  - two.b\n- three\n\n3. c\n4. d\n\n- [x] done\n- [ ] open",
      ),
    );
    expect(h).toContain(
      "<ul><li>one</li><li>two<ul><li>two.a</li><li>two.b</li></ul></li><li>three</li></ul>",
    );
    expect(h).toContain('<ol start="3"><li>c</li><li>d</li></ol>');
    expect(h).toContain("<li>&#9745; done</li><li>&#9744; open</li>");
  });

  it("renders a pipe table with alignment", () => {
    const h = plain(
      inner(
        "| Item | Amount |\n|:-----|-------:|\n| Rent | $1,200 |\n| **Total** | $1,200 |",
      ),
    );
    expect(h).toContain(
      '<table cellpadding="0" cellspacing="0"><thead><tr><th>Item</th><th>Amount</th></tr></thead>',
    );
    expect(h).toContain(
      "<tr><td><strong>Total</strong></td><td>$1,200</td></tr>",
    );
    expect(inner("| a | b |\n|---|--:|\n| 1 | 2 |")).toContain(
      "text-align:right;",
    );
  });

  it("renders quotes, rules and fenced code verbatim", () => {
    const h = plain(
      inner(
        '> quoted **text**\n\n---\n\n```js\nconst a = "<b>";\n**not bold**\n```',
      ),
    );
    expect(h).toContain(
      "<blockquote><p>quoted <strong>text</strong></p></blockquote>",
    );
    expect(h).toContain("<hr>");
    expect(h).toContain(
      "<pre><code>const a = &quot;&lt;b&gt;&quot;;\n**not bold**</code></pre>",
    );
  });
});

describe("mailHtml: plain text", () => {
  it("keeps paragraphs and line breaks and links addresses", () => {
    const h = plain(
      inner(
        "Hi Person B,\nthe bill is ready: https://example.test/bill.\n\nThanks,\nThe agent (agent@example.test)",
      ),
    );
    expect(h).toBe(
      '<p>Hi Person B,<br>\nthe bill is ready: <a href="https://example.test/bill">https://example.test/bill</a>.</p>\n' +
        '<p>Thanks,<br>\nThe agent (<a href="mailto:agent@example.test">agent@example.test</a>)</p>',
    );
  });

  it("is a complete document with inline styles and no style sheet", () => {
    const doc = mailHtml("Hello");
    expect(doc).toMatch(/^<!DOCTYPE html><html><head><meta charset="utf-8">/);
    expect(doc).not.toContain("<style");
    expect(doc).toContain("font-family:");
  });
});

describe("mailHtml: safe by construction", () => {
  it.each([
    ["<script>alert(1)</script>", "&lt;script&gt;alert(1)&lt;/script&gt;"],
    ["<img src=x onerror=alert(1)>", "&lt;img src=x onerror=alert(1)&gt;"],
    ["[click](javascript:alert(1))", "[click](javascript:alert(1))"],
    ["[x](data:text/html,hi)", "[x](data:text/html,hi)"],
    [
      "![pic](https://tracker.example.test/p.gif)",
      '!<a href="https://tracker.example.test/p.gif">pic</a>',
    ],
    [
      '[a](https://x.test/" onmouseover="b)',
      '<a href="https://x.test/">https://x.test/</a>&quot; onmouseover=&quot;b)',
    ],
    ["`<iframe>`", "<code>&lt;iframe&gt;</code>"],
  ])("%s", (body, expected) => {
    const h = plain(inner(body));
    expect(h).toContain(expected);
    expect(h).not.toMatch(
      /<(script|img|iframe)|javascript:<|href="(?!https?:|mailto:)/i,
    );
  });

  it("never emits a tag the renderer does not write", () => {
    const allowed = new Set([
      "p",
      "br",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "strong",
      "em",
      "del",
      "code",
      "pre",
      "a",
      "ul",
      "ol",
      "li",
      "blockquote",
      "hr",
      "table",
      "thead",
      "tbody",
      "tr",
      "th",
      "td",
      "div",
      "body",
      "html",
      "head",
      "meta",
      "!DOCTYPE",
    ]);
    const nasty =
      "<svg/onload=x> **<b>x</b>** _<i>y</i>_ [<a href=x>](https://ok.test) | <u> | b |\n|---|---|\n| <p> | `</code><script>` |\n> <style>x</style>\n- <li>z";
    for (const m of mailHtml(nasty).matchAll(/<\/?([!A-Za-z0-9]+)/g))
      expect(allowed).toContain(m[1]);
  });
});

describe("mailBodies", () => {
  it("sends the text as written and its HTML as the alternative", () => {
    const b = mailBodies("**Hi**");
    expect(b.text).toBe("**Hi**");
    expect(b.html).toContain("<strong>Hi</strong>");
    const mime = composeMessage(
      { to: [{ address: "b@example.test" }], subject: "s", ...b },
      { from: "a@example.test" },
    );
    expect(mime).toContain("Content-Type: multipart/alternative");
    expect(mime).toContain("Content-Type: text/plain; charset=UTF-8");
    expect(mime).toContain("Content-Type: text/html; charset=UTF-8");
  });

  it("falls back to plain text when the HTML would pass the limit", () => {
    const huge = "| a | b |\n|---|---|\n" + "| x | y |\n".repeat(40_000);
    expect(mailHtml(huge).length).toBeGreaterThan(MAIL_HTML_MAX);
    expect(mailBodies(huge)).toEqual({ text: huge });
  });
});
