// The codes of saving a page as a PDF and of the browser's Save window (E57.14, #1148; decision record docs/decisions/agent-files.md §5),
// and the one sentence the model reads for each.
export const SAVE_SENTENCES = {
  NO_SAVE_DIALOG:
    "The browser shows no Save window that this job can answer. Nothing was typed. If the page should have opened one, press its save or export control again; if the window belongs to something this job did not start, ask the owner.",
  SAVE_NOT_WRITTEN: 'The Save window was answered, but the page has not finished writing the file. Call save_dialog_accept again to store it.',
  SAVE_NOT_FOUND: 'The file the page saved is no longer on the machine that runs the browser. Save it from the page again.',
  SAVE_BUSY: 'The browser is waiting for the owner right now, so nothing can be saved from it. Try again afterwards.',
  PDF_FAILED: 'The browser could not save this page as a PDF. Check that the page has finished loading and try again.',
} as const;
