// The codes `file_view` can end on (E58.18, #1247), beyond those it shares with `file_read` (`PASSWORD_PROTECTED`). Each sentence is fixed:
// no text of a file or of a renderer is ever part of it.
export const VIEW_SENTENCES = {
  NOT_VIEWABLE:
    'This kind of file cannot be shown as pages. file_view shows PDF files and images (PNG, JPEG, WebP, GIF); for a text, CSV, Word or Excel file use file_read.',
  TOO_LARGE_TO_VIEW: 'This file is too large or too complex to show within the limits. For a PDF, ask for fewer pages with page_from and page_to. Otherwise tell the owner.',
  VIEW_FAILED: 'This file could not be shown: it is damaged or not what its type says. Do not guess what it says: get it again, or tell the owner.',
  VIEW_LIMIT_REACHED: 'Cap reached: this job has already viewed as many file pages as it may. Do not view more; work with what you have, or tell the owner.',
} as const;
