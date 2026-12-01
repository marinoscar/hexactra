import { Markdown } from '@tiptap/markdown';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { useEffect, useRef } from 'react';

import { GoalParamHighlight } from './goalParamHighlight';
import type { ToolbarAction } from './MarkdownToolbar';
import { tidyMarkdown } from './tidyMarkdown';

/** What the goal field can ask of the formatted editor. */
export interface FormattedEditorHandle {
  /** Runs a toolbar action at the selection. */
  run: (action: ToolbarAction) => void;
  /** Whether an action is on at the selection (bold inside bold text). */
  isActive: (action: ToolbarAction) => boolean;
  /** Puts text (a `{{Name}}`) at the caret. */
  insert: (text: string) => void;
}

export interface GoalFormattedEditorProps {
  /** The goal's Markdown. */
  value: string;
  onChange: (markdown: string) => void;
  disabled?: boolean;
  /** The field's accessible name. */
  label: string;
  /** Called with the editor's handle once it exists, and again on every selection change (the toolbar shows what is on). */
  onHandle: (handle: FormattedEditorHandle) => void;
}

/** The usual formatting, links that never open in the editor, the Markdown reader and writer, and the placeholder highlight. */
const extensions = [
  StarterKit.configure({ link: { openOnClick: false, autolink: true, HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' } }, underline: false }),
  Markdown.configure({ indentation: { style: 'space', size: 2 } }),
  GoalParamHighlight,
];

function run(editor: Editor, action: ToolbarAction) {
  const chain = editor.chain().focus();
  switch (action) {
    case 'bold':
      return chain.toggleBold().run();
    case 'italic':
      return chain.toggleItalic().run();
    case 'heading':
      return chain.toggleHeading({ level: 2 }).run();
    case 'bullet':
      return chain.toggleBulletList().run();
    case 'number':
      return chain.toggleOrderedList().run();
    case 'code':
      return chain.toggleCode().run();
    case 'link': {
      const before = editor.getAttributes('link').href as string | undefined;
      const href = window.prompt('Link address', before ?? 'https://');
      if (href === null) return;
      if (!href.trim()) return chain.extendMarkRange('link').unsetLink().run();
      if (!/^(https?:|mailto:)/i.test(href.trim())) return;
      return chain.extendMarkRange('link').setLink({ href: href.trim() }).run();
    }
  }
}

const ACTIVE: Record<ToolbarAction, string> = { bold: 'bold', italic: 'italic', heading: 'heading', bullet: 'bulletList', number: 'orderedList', code: 'code', link: 'link' };

/**
 * The goal in a formatted editor (#1256): bold, lists, headings and links as they look, over the same Markdown text the Text view edits.
 *
 * The editor writes back only when the owner changes something in it, so opening it and switching away leaves the goal byte for byte as
 * it was. `{{Name}}` is text drawn as a token. Loaded lazily, and holds no MUI component (the goal field draws its frame and toolbar):
 * a lazy chunk that imports MUI would reshape the chunks the Knowledge Graph map shares (`npm run bundle:compare`).
 */
export default function GoalFormattedEditor({ value, onChange, disabled, label, onHandle }: GoalFormattedEditorProps) {
  const last = useRef(value);
  const editor = useEditor({
    extensions,
    content: value,
    contentType: 'markdown',
    editable: !disabled,
    immediatelyRender: true,
    editorProps: { attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-label': label } },
    onUpdate: ({ editor: e }) => {
      const md = tidyMarkdown(e.getMarkdown());
      last.current = md;
      onChange(md);
    },
  });

  // A change from outside (Insert parameter, Undo of a removal): load it, without writing back.
  useEffect(() => {
    if (!editor || value === last.current) return;
    last.current = value;
    editor.commands.setContent(value, { contentType: 'markdown', emitUpdate: false });
  }, [editor, value]);

  useEffect(() => {
    // No update event: making the editor editable is not an edit, and must not write the goal back.
    editor?.setEditable(!disabled, false);
  }, [editor, disabled]);

  useEffect(() => {
    if (!editor) return;
    const handle: FormattedEditorHandle = {
      run: (a) => run(editor, a),
      isActive: (a) => editor.isActive(ACTIVE[a]),
      insert: (text) => editor.chain().focus().insertContent(text).run(),
    };
    const report = () => onHandle({ ...handle });
    report();
    editor.on('selectionUpdate', report);
    editor.on('transaction', report);
    return () => {
      editor.off('selectionUpdate', report);
      editor.off('transaction', report);
    };
  }, [editor, onHandle]);

  return <EditorContent editor={editor} data-testid="goal-formatted" />;
}
