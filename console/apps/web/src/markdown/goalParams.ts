// `{{Name}}` placeholders inside Markdown (#1256). The same pattern the goal parser uses for a placeholder's shape: two braces, a name
// with no brace and no line break, two braces. Used by the renderer (a chip) and the formatted editor (an atomic token).

/** A placeholder at the start of `src`; the inner text is kept exactly (spaces included), so writing it back is lossless. */
export const PARAM_AT_START = /^\{\{([^{}\n]{1,80})\}\}/;
/** Every placeholder in a text. */
export const PARAM_ANYWHERE = /\{\{([^{}\n]{1,80})\}\}/g;

/** A placeholder's visible name: its inner text, trimmed. */
export const paramLabel = (inner: string): string => inner.trim();
