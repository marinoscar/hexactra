// The port that writes a document into agent storage (E57.31, #1325): `document_create` hands it a validated document model, and the host
// writes the `.docx` and stores it. This package never sees a byte, an image or the written file.
//
// What a correct implementation guarantees:
//   * It refuses a document whose text holds Secret Material (`DOCUMENT_HAS_SECRET`): nothing is written or stored.
//   * A picture is a PNG or JPEG file of the run's owner in agent storage, or a masked trace screenshot of a step of THIS run; anything else
//     is refused before the document is written (`IMAGE_NOT_SUPPORTED`, `IMAGE_TOO_LARGE`, `SCREENSHOT_NOT_FOUND`, or a store code).
//   * It stores the file with the source `generated`, for the run's owner (a benchmark trial: the trial), and records the run.
//   * A failure stores nothing, and it throws a `FileToolError` and nothing else: the text of what the store threw is never read.
import type { DocumentModel } from '../document';
import type { FileView } from './store';

export interface DocumentPort {
  create(req: { document: DocumentModel; signal?: AbortSignal }): Promise<FileView>;
}
