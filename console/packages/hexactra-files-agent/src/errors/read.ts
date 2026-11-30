// The codes `file_read` can end on (E57.18, #1152). Each sentence is fixed: no text of a file or of a parser is ever part of it.
export const READ_SENTENCES = {
  NO_TEXT: 'This file has no text that can be read. A scanned document or a picture holds none, and text in pictures is not read here. Do not guess what it says. If the goal says where else the values are (for example the same document on the website), read them there; otherwise tell the owner.',
  UNSUPPORTED_TYPE: 'This kind of file cannot be read as text. file_read reads text, CSV, JSON, XML, Markdown, HTML, PDF, Word (.docx) and Excel (.xlsx) files.',
  TOO_LARGE_TO_READ:
    'This file is too large or too complex to read as text within the limits. For a PDF, read fewer pages with page_from and page_to; for a workbook, fewer rows with max_rows. Otherwise tell the owner.',
  PASSWORD_PROTECTED: 'This file is protected with a password, so it cannot be read. Ask the owner for a copy without a password; do not ask for the password.',
  PARSE_FAILED: 'This file could not be read: it is damaged or not what its type says. Do not guess what it says. If the goal says where else the values are (for example the same document on the website), read them there; otherwise get it again, or tell the owner.',
  PARSER_UNAVAILABLE: 'The file reader is not working right now; this is not a problem with the file. Do not guess what it says and do not get it again. If the goal says where else the values are (for example the same document on the website), read them there; otherwise tell the owner that file reading needs their administrator (the Doctor shows it).',
  READ_LIMIT_REACHED: 'Cap reached: this job has already read as much text from files as it may. Do not read more; work with what you have, or tell the owner.',
} as const;
