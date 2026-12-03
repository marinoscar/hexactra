// The codes `document_create` can end on (E57.31, #1325), and the one sentence the model reads for each. No text of the document, a file or
// the store is ever part of one.
export const DOCUMENT_SENTENCES = {
  DOCUMENT_HAS_SECRET:
    'Refused: the document would hold a secret (a password, a code, a token, or a full card, account, IBAN, routing or Social Security number). A document never holds Secret Material: leave it out, or keep only the last four digits. Nothing was written.',
  DOCUMENT_INVALID:
    'Refused: the document cannot be written as given. Check that each picture names exactly one of file or step, that every link is an https, http or mailto address, and that it stays within the limits (200,000 characters, 30 pictures, 5,000 table cells). Nothing was written.',
  IMAGE_NOT_SUPPORTED: 'Refused: a picture of the document is not a PNG or JPEG image in agent storage. Only PNG and JPEG files can be placed in a document. Nothing was written.',
  IMAGE_TOO_LARGE: 'Refused: a picture of the document is larger than one picture may be (10 MB). Use a smaller picture. Nothing was written.',
  SCREENSHOT_NOT_FOUND: 'Refused: a step named for a picture has no stored screenshot of this job. Use save_screenshot first: it returns the step to use. Nothing was written.',
  DOCUMENT_TOO_LARGE: 'Refused: the document is larger than a file may be. Use fewer or smaller pictures. Nothing was written.',
} as const;
