import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

import { PARAM_ANYWHERE } from './goalParams';

const key = new PluginKey('goalParamHighlight');

/**
 * `{{Name}}` in the formatted editor (#1256): the placeholder stays ordinary text, so bold, italics or a link around it are kept like
 * around any word, and it is only DRAWN as a token (a decoration, class `goal-param-token`). The writer may escape characters inside it;
 * `tidyMarkdown` takes every escape inside `{{ }}` out again, so a placeholder always comes back exactly as it was typed.
 */
export const GoalParamHighlight = Extension.create({
  name: 'goalParamHighlight',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key,
        props: {
          decorations(state) {
            const marks: Decoration[] = [];
            state.doc.descendants((node, pos) => {
              if (!node.isText || !node.text || !node.text.includes('{{')) return;
              for (const m of node.text.matchAll(PARAM_ANYWHERE)) {
                const from = pos + (m.index ?? 0);
                marks.push(Decoration.inline(from, from + m[0].length, { class: 'goal-param-token', 'data-goal-param': m[0] }));
              }
            });
            return DecorationSet.create(state.doc, marks);
          },
        },
      }),
    ];
  },
});
