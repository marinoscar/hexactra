import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { DoctorCheckRegistry, type DoctorCheck, type DoctorCheckOutcome } from '@marinoscar/platform-api/doctor';

import { parserUnavailableSinceStart, pdfSelfTest } from './extract/self-test';

/**
 * `files.pdf_reader` in the admin Doctor (E58.12, #1234): reads a tiny embedded PDF in the real extraction thread, exactly as `file_read`
 * reads a stored one, and shows how many reads since start ended `PARSER_UNAVAILABLE` (ours, not the file's). Read-only: a parse in a
 * thread of its own, no write, no file of an owner. The same self-test runs once at start, and a failure is logged (the error's name only).
 */
@Injectable()
export class PdfReaderDoctorCheck implements DoctorCheck, OnModuleInit, OnApplicationBootstrap {
  readonly id = 'files.pdf_reader';
  readonly category = 'runs';
  readonly label = 'File reader (PDF)';
  private readonly log = new Logger('PdfReader');

  constructor(private readonly registry: DoctorCheckRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  onApplicationBootstrap(): void {
    // In the background: start never waits on it, and its outcome is only logged.
    void pdfSelfTest()
      .then((r) => {
        if (!r.ok) this.log.error(`PDF reader self-test failed: ${r.code}${r.ok === false && r.failure ? ` (${r.failure})` : ''}; file_read cannot read PDFs`);
      })
      .catch(() => undefined);
  }

  async run(): Promise<DoctorCheckOutcome> {
    const since = parserUnavailableSinceStart();
    const data = { parserUnavailableSinceStart: since.count, lastFailure: since.last };
    try {
      const r = await pdfSelfTest();
      if (!r.ok) {
        return {
          status: 'fail',
          detail: `The PDF reader could not read its self-test PDF (${r.code}${r.failure ? `, ${r.failure}` : ''}): file_read cannot read PDFs.`,
          remedy: 'Update the console image (hexactra deploy): the API image must carry the PDF parser (unpdf). See docs/files.md, "Reading a file\'s text".',
          data: { ...data, code: r.code },
        };
      }
      if (since.count > 0) {
        return { status: 'warn', detail: `The PDF reader works now, but ${since.count} read(s) since start found it unavailable.`, remedy: 'Check the API log for "the file reader is unavailable".', data: { ...data, ms: r.ms } };
      }
      return { status: 'pass', detail: `Read the self-test PDF in ${r.ms} ms.`, data: { ...data, ms: r.ms } };
    } catch {
      return { status: 'fail', detail: 'The PDF reader self-test could not run.', remedy: 'Check the API log.', data };
    }
  }
}
