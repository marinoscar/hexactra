import CodeIcon from '@mui/icons-material/Code';
import FormatBoldIcon from '@mui/icons-material/FormatBold';
import FormatItalicIcon from '@mui/icons-material/FormatItalic';
import FormatListBulletedIcon from '@mui/icons-material/FormatListBulleted';
import FormatListNumberedIcon from '@mui/icons-material/FormatListNumbered';
import LinkIcon from '@mui/icons-material/Link';
import TitleIcon from '@mui/icons-material/Title';
import type { SvgIconComponent } from '@mui/icons-material';
import { Box, IconButton, Tooltip } from '@mui/material';

export type ToolbarAction = 'bold' | 'italic' | 'heading' | 'bullet' | 'number' | 'link' | 'code';

const BUTTONS: { action: ToolbarAction; label: string; Icon: SvgIconComponent }[] = [
  { action: 'bold', label: 'Bold', Icon: FormatBoldIcon },
  { action: 'italic', label: 'Italic', Icon: FormatItalicIcon },
  { action: 'heading', label: 'Heading', Icon: TitleIcon },
  { action: 'bullet', label: 'Bulleted list', Icon: FormatListBulletedIcon },
  { action: 'number', label: 'Numbered list', Icon: FormatListNumberedIcon },
  { action: 'link', label: 'Link', Icon: LinkIcon },
  { action: 'code', label: 'Code', Icon: CodeIcon },
];

/** The formatting buttons, shared by the Text and Formatted views (#1256). The mouse never takes the focus from the field. */
export function MarkdownToolbar({ onAction, disabled, active }: { onAction: (a: ToolbarAction) => void; disabled?: boolean; active?: (a: ToolbarAction) => boolean }) {
  return (
    <Box role="toolbar" aria-label="Formatting" sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.25, px: 0.5, py: 0.25, borderBottom: 1, borderColor: 'divider' }}>
      {BUTTONS.map(({ action, label, Icon }) => {
        const on = active?.(action) ?? false;
        return (
          <Tooltip key={action} title={label}>
            <span>
              <IconButton
                size="small"
                aria-label={label}
                aria-pressed={active ? on : undefined}
                disabled={disabled}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onAction(action)}
                color={on ? 'primary' : 'default'}
                sx={{ width: { xs: 40, md: 32 }, height: { xs: 40, md: 32 }, borderRadius: 1, ...(on ? { bgcolor: 'action.selected' } : {}) }}
              >
                <Icon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
        );
      })}
    </Box>
  );
}
