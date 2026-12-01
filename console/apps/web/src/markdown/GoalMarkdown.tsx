import { Box, Link, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { PARAM_ANYWHERE, paramLabel } from './goalParams';

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> };

/** A remark plugin: each `{{Name}}` in text becomes its own node, drawn as a chip (`span.goal-param`). Never in code. */
function remarkGoalParams() {
  const visit = (node: MdNode) => {
    if (!node.children) return;
    const next: MdNode[] = [];
    for (const child of node.children) {
      if (child.type === 'text' && child.value && child.value.includes('{{')) {
        let at = 0;
        for (const m of child.value.matchAll(PARAM_ANYWHERE)) {
          const i = m.index ?? 0;
          if (i > at) next.push({ type: 'text', value: child.value.slice(at, i) });
          next.push({ type: 'goalParam', value: m[0], data: { hName: 'span', hProperties: { className: ['goal-param'], 'data-param': paramLabel(m[1]!) }, hChildren: [{ type: 'text', value: paramLabel(m[1]!) }] } });
          at = i + m[0].length;
        }
        if (at < child.value.length) next.push({ type: 'text', value: child.value.slice(at) });
      } else {
        visit(child);
        next.push(child);
      }
    }
    node.children = next;
  };
  return (tree: MdNode) => visit(tree);
}

export interface GoalMarkdownProps {
  /** The goal: Markdown text. Pass a masked goal wherever the page masks it. */
  children: string;
  /** Draw each `{{Name}}` as a chip (the editor's Preview, the task page). A run's goal has values, not placeholders. */
  params?: boolean;
  /** Smaller type, as body2 (the run page's Goal section). */
  dense?: boolean;
  /** Keep a single line break inside a paragraph as a break (a run's result, written as plain text by the agent, #1267). */
  breaks?: boolean;
  'data-testid'?: string;
}

/**
 * A goal or a run's result rendered from Markdown (#1256, #1267): the editor's Preview, the task page, the run page's Goal section,
 * the run page's outcome and the chat's result card use this one renderer.
 *
 * Safe by construction: raw HTML in the goal is shown as text (never parsed), a link opens in a new tab with `noopener noreferrer`,
 * and an image is drawn as a link to it (nothing remote is loaded). GitHub-flavoured extras (lists with checkboxes, tables,
 * strikethrough) are on.
 */
export function GoalMarkdown({ children, params = false, dense = false, breaks = false, ...rest }: GoalMarkdownProps) {
  const components: Components = {
    a: ({ href, children: text }) => (
      <Link href={href} target="_blank" rel="noopener noreferrer" underline="hover" sx={{ overflowWrap: 'anywhere' }}>
        {text}
      </Link>
    ),
    img: ({ src, alt }) => (
      <Link href={typeof src === 'string' ? src : undefined} target="_blank" rel="noopener noreferrer" underline="hover">
        {alt || 'image'}
      </Link>
    ),
    span: ({ className, children: text, ...props }) =>
      params && className === 'goal-param' ? (
        <Box
          component="span"
          data-param={(props as Record<string, unknown>)['data-param'] as string}
          sx={(t) => ({ px: 0.75, py: '1px', borderRadius: 1, bgcolor: alpha(t.palette.primary.main, 0.14), color: 'primary.main', fontWeight: 600, whiteSpace: 'nowrap' })}
        >
          {text}
        </Box>
      ) : (
        <span>{className === 'goal-param' ? `{{${String(text)}}}` : text}</span>
      ),
  };
  return (
    <Typography
      component="div"
      variant={dense ? 'body2' : 'body1'}
      data-testid={rest['data-testid']}
      sx={{
        overflowWrap: 'anywhere',
        '& > :first-of-type': { mt: 0 },
        '& > :last-child': { mb: 0 },
        '& p': { my: 1, ...(breaks ? { whiteSpace: 'pre-line' } : {}) },
        '& h1, & h2, & h3, & h4, & h5, & h6': { fontSize: dense ? '1rem' : '1.1rem', fontWeight: 700, mt: 1.5, mb: 0.75, lineHeight: 1.35 },
        '& ul, & ol': { my: 1, pl: 3 },
        '& li + li': { mt: 0.25 },
        '& code': { fontFamily: 'monospace', fontSize: '0.9em', px: 0.5, borderRadius: 0.5, bgcolor: 'action.hover' },
        '& pre': { p: 1.5, borderRadius: 1, bgcolor: 'action.hover', overflowX: 'auto' },
        '& pre code': { px: 0, bgcolor: 'transparent' },
        '& blockquote': { m: 0, my: 1, pl: 1.5, borderLeft: 3, borderColor: 'divider', color: 'text.secondary' },
        '& table': { borderCollapse: 'collapse', display: 'block', maxWidth: '100%', overflowX: 'auto', my: 1 },
        // A cell keeps whole words (a narrow screen scrolls the table in its own box instead of breaking "Amount" into letters).
        '& th, & td': { border: 1, borderColor: 'divider', px: 1, py: 0.5, overflowWrap: 'normal', wordBreak: 'normal', minWidth: '8ch', verticalAlign: 'top' },
        '& th': { textAlign: 'left', fontWeight: 600, whiteSpace: 'nowrap' },
        '& hr': { border: 0, borderTop: 1, borderColor: 'divider', my: 1.5 },
      }}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkGoalParams]} skipHtml={false} components={components} urlTransform={safeUrl}>
        {children}
      </ReactMarkdown>
    </Typography>
  );
}

/** Links to http(s) and mailto only; anything else (javascript:, data:) becomes no link. */
function safeUrl(url: string): string {
  return /^(https?:|mailto:)/i.test(url) ? url : '';
}
