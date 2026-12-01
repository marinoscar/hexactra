/**
 * The formatted editor's Markdown, with the escapes it does not need taken out (#1256).
 *
 * The editor's writer escapes every `\ ` * _ [ ] ~` in text and writes `& < >` as entities, so `file_name` would come back as
 * `file\_name` and `Q & A` as `Q &amp; A`: noise in the text the agent reads. This removes only what Markdown provably does not need,
 * outside code, so the result renders exactly the same:
 *
 * - `\_` inside a word (an underscore between letters or digits never starts emphasis);
 * - `\*`, `\_`, `\~` with white space on both sides (a delimiter that cannot open or close);
 * - `&amp;` that does not start an entity, `&lt;` that cannot start a tag, `&gt;` not at the start of a line (not a quote);
 * - every escape inside a `{{Name}}` placeholder, so a placeholder always reads exactly as it was typed.
 *
 * What stays escaped (`3\*4`, `\[`) still renders as the plain character.
 */
export function tidyMarkdown(md: string): string {
  return md
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : tidyText(part)))
    .join('');
}

function tidyText(s: string): string {
  return s
    .replace(/\{\{[^{}\n]*\}\}/g, (p) => p.replace(/\\([\\`*_[\]~])/g, '$1'))
    .replace(/(?<=[\p{L}\p{N}])\\_(?=[\p{L}\p{N}])/gu, '_')
    .replace(/(?<=\s|^)\\([*_~])(?=\s|$)/gmu, '$1')
    .replace(/&amp;(?![#\p{L}\p{N}]+;)/gu, '&')
    .replace(/&lt;(?=[\s\d=]|$)/gmu, '<')
    .replace(/(?<=\S[^\n]*)&gt;/gu, '>');
}
