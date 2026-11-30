// E57.2 (#1135): a file's type is sniffed from its first bytes; the name's extension is a hint at most.
import { OCTET_STREAM, SNIFF_BYTES, extensionAllows, looksLikeText, sniffFileType } from '../src/agent-files/file-type';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const PDF = Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj\n', 'latin1');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0, 8, 0]);
const CFB = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0]);
const EXE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0, 0, 0]);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

describe('sniffFileType', () => {
  it('stores a PNG named report.pdf as image/png, with mismatch', () => {
    expect(sniffFileType(PNG, 'report.pdf')).toEqual({ contentType: 'image/png', mismatch: true });
  });

  // The download matrix (#1147): what the node hands over for rows 22 and 23 (tests/e2e/files-download.e2e.mjs).
  it('reads the type of a download with no name from its bytes, and records a sign-in page served as report.pdf', () => {
    expect(sniffFileType(PNG, 'file')).toEqual({ contentType: 'image/png', mismatch: false });
    const html = Buffer.from('<!doctype html>\n<html><head><title>Sign in</title></head><body><p>Your session expired.</p></body></html>\n');
    expect(sniffFileType(html, 'report.pdf')).toEqual({ contentType: 'text/html', mismatch: true });
  });

  it('agrees with a matching extension', () => {
    expect(sniffFileType(PNG, 'chart.png')).toEqual({ contentType: 'image/png', mismatch: false });
    expect(sniffFileType(PDF, 'statement.pdf')).toEqual({ contentType: 'application/pdf', mismatch: false });
    expect(sniffFileType(JPEG, 'photo.JPG')).toEqual({ contentType: 'image/jpeg', mismatch: false });
    expect(sniffFileType(JPEG, 'photo.jpeg')).toEqual({ contentType: 'image/jpeg', mismatch: false });
  });

  it('lets the extension choose among the formats a container allows, never outside them', () => {
    expect(sniffFileType(ZIP, 'letter.docx')).toEqual({ contentType: DOCX, mismatch: false });
    expect(sniffFileType(ZIP, 'budget.xlsx')).toEqual({ contentType: XLSX, mismatch: false });
    expect(sniffFileType(ZIP, 'archive.zip')).toEqual({ contentType: 'application/zip', mismatch: false });
    expect(sniffFileType(ZIP, 'archive')).toEqual({ contentType: 'application/zip', mismatch: false });
    expect(sniffFileType(ZIP, 'picture.png')).toEqual({ contentType: 'application/zip', mismatch: true });
    expect(sniffFileType(CFB, 'old.xls')).toEqual({ contentType: 'application/vnd.ms-excel', mismatch: false });
    expect(sniffFileType(CFB, 'old.doc')).toEqual({ contentType: 'application/msword', mismatch: false });
  });

  it('names an executable whatever it is called', () => {
    expect(sniffFileType(EXE, 'agnp.exe')).toEqual({ contentType: 'application/vnd.microsoft.portable-executable', mismatch: false });
    expect(sniffFileType(EXE, 'invoice.pdf')).toEqual({ contentType: 'application/vnd.microsoft.portable-executable', mismatch: true });
    expect(sniffFileType(Buffer.from('Cr24\u0003\u0000\u0000\u0000', 'latin1'), 'ext.crx')).toEqual({ contentType: 'application/x-chrome-extension', mismatch: false });
  });

  it('recognises text, and lets the extension choose only among text types', () => {
    expect(sniffFileType(Buffer.from('date,amount\n2026-03-01,12.50\n'), 'march.csv')).toEqual({ contentType: 'text/csv', mismatch: false });
    expect(sniffFileType(Buffer.from('{"balance": 12.5}'), 'data.json')).toEqual({ contentType: 'application/json', mismatch: false });
    expect(sniffFileType(Buffer.from('plain words, façade, 請求書'), 'notes')).toEqual({ contentType: 'text/plain', mismatch: false });
    expect(sniffFileType(Buffer.from('plain words'), 'notes.unknownext')).toEqual({ contentType: 'text/plain', mismatch: false });
    // Text named like a program or a PDF stays text, and says it disagrees.
    expect(sniffFileType(Buffer.from('echo hello'), 'agnp.exe')).toEqual({ contentType: 'text/plain', mismatch: true });
    expect(sniffFileType(Buffer.from('not a pdf'), 'statement.pdf')).toEqual({ contentType: 'text/plain', mismatch: true });
    // Bytes that begin like an HTML document are HTML whatever the name says.
    expect(sniffFileType(Buffer.from('  <!DOCTYPE html><html><body>hi</body></html>'), 'statement.csv')).toEqual({ contentType: 'text/html', mismatch: true });
    expect(sniffFileType(Buffer.from('<html lang="en">'), 'page.html')).toEqual({ contentType: 'text/html', mismatch: false });
  });

  it('falls back to application/octet-stream', () => {
    const noise = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x80, 0x81, 0x00, 0x13, 0x37]);
    expect(sniffFileType(noise, 'blob.bin')).toEqual({ contentType: OCTET_STREAM, mismatch: false });
    expect(sniffFileType(noise, 'blob')).toEqual({ contentType: OCTET_STREAM, mismatch: false });
    expect(sniffFileType(noise, 'statement.csv')).toEqual({ contentType: OCTET_STREAM, mismatch: true });
    expect(sniffFileType(Buffer.alloc(0), 'empty.pdf')).toEqual({ contentType: OCTET_STREAM, mismatch: false });
  });

  it('looks at no more than the first bytes, and is not fooled by a head that ends inside a character', () => {
    const big = Buffer.concat([PNG, Buffer.alloc(1_000_000, 7)]);
    expect(sniffFileType(big, 'x.png').contentType).toBe('image/png');
    const text = Buffer.from('é'.repeat(SNIFF_BYTES));
    expect(looksLikeText(text.subarray(0, SNIFF_BYTES))).toBe(true);
    expect(looksLikeText(text.subarray(0, 101))).toBe(false); // a short file that ends inside a character is not valid text
    expect(looksLikeText(Buffer.from([0x68, 0x00, 0x69]))).toBe(false);
  });

  it('knows which types an extension stands for', () => {
    expect(extensionAllows('pdf', 'application/pdf')).toBe(true);
    expect(extensionAllows('pdf', 'image/png')).toBe(false);
    expect(extensionAllows('weird', 'image/png')).toBeNull();
    expect(extensionAllows('', 'image/png')).toBeNull();
  });
});
