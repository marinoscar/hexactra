// The pure parts of MCP files (E57.21, #1155): which binary blocks of a tool's result are kept as files and how they are named, how a
// resource link is listed, and which fields of a tool's input schema take a file's content (by schema only, never by name).
import { fieldName, fileFields, valueAt, withValueAt } from '../src/connections/mcp/mcp-files';
import { MCP_RESULT_MAX_FILES, normalizeResult } from '../src/connections/mcp/mcp-result';

const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('normalizeResult with keepFiles', () => {
  const content = [
    { type: 'text', text: 'Two charts.' },
    { type: 'image', data: b64('png-1'), mimeType: 'image/png' },
    { type: 'audio', data: b64('wav'), mimeType: 'audio/wav' },
    { type: 'resource', resource: { uri: 'file:///reports/Q3%20chart.pdf?x=1', mimeType: 'application/pdf', blob: b64('%PDF') } },
    { type: 'resource', resource: { uri: 'https://x.example.test/notes', text: 'inline text' } },
    { type: 'resource_link', uri: 'https://links.example.test/a.pdf', name: 'A "report"' },
    { type: 'image', data: 'not base64!', mimeType: 'image/png' },
  ];

  it('keeps nothing and says what it dropped without keepFiles, exactly as before', () => {
    const r = normalizeResult({ content, isError: false }, 1000);
    expect(r).toEqual({ text: 'Two charts.\ninline text', isError: false, truncated: false, dropped: '2 images, 1 audio clip, 1 resource link (not followed), 1 binary resource', files: [], links: [] });
  });

  it('keeps images, audio and blobs as files with a name, lists the link as text, and drops what is not base64', () => {
    const r = normalizeResult({ content, isError: false }, 1000, [], { keepFiles: MCP_RESULT_MAX_FILES });
    expect(r.files.map(({ kind, mimeType, name }) => ({ kind, mimeType, name }))).toEqual([
      { kind: 'image', mimeType: 'image/png', name: 'image-1.png' },
      { kind: 'audio', mimeType: 'audio/wav', name: 'audio-2.wav' },
      { kind: 'resource', mimeType: 'application/pdf', name: 'Q3 chart.pdf' },
    ]);
    expect(r.files[2]!.data).toBe(b64('%PDF'));
    expect(r.links).toEqual(["Resource link (not fetched): \"A 'report'\" https://links.example.test/a.pdf"]);
    expect(r.dropped).toBe("1 image, 1 resource link (not followed)");
    expect(r.text).toBe('Two charts.\ninline text');
  });

  it('keeps at most the number asked and counts the rest as dropped', () => {
    const many = Array.from({ length: 12 }, () => ({ type: 'image', data: b64('x'), mimeType: 'image/jpeg' }));
    const r = normalizeResult({ content: many, isError: false }, 1000, [], { keepFiles: 10 });
    expect(r.files).toHaveLength(10);
    expect(r.files[0]!.name).toBe('image-1.jpg');
    expect(r.dropped).toBe('2 images');
  });

  it('redacts a secret out of a listed link', () => {
    const r = normalizeResult({ content: [{ type: 'resource_link', uri: 'https://x.example.test/?t=s3cr3t-value-123' }], isError: false }, 1000, ['s3cr3t-value-123'], { keepFiles: 1 });
    expect(r.links[0]).not.toContain('s3cr3t-value-123');
  });
});

describe('fileFields', () => {
  it('finds a string the schema says is bytes, at the top and nested, and nothing by name alone', () => {
    const schema = {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'The file' },
        attachment: { type: 'string', contentEncoding: 'base64' },
        photo: { type: 'string', format: 'byte' },
        resource: { type: 'object', properties: { uri: { type: 'string' }, blob: { type: 'string', contentEncoding: 'BASE64' } } },
        many: { type: 'array', items: { type: 'string', contentEncoding: 'base64' } },
        count: { type: 'integer', format: 'byte' },
      },
    };
    expect(fileFields(schema).map(fieldName)).toEqual(['attachment', 'photo', 'resource.blob']);
    expect(fileFields({ type: 'object', properties: { file: { type: 'string' }, data: { type: 'string', description: 'base64 content' } } })).toEqual([]);
  });

  it('reads and replaces a value at a path without touching the original', () => {
    const args = { a: 'x', resource: { uri: 'u', blob: 'file_0123456789' } };
    expect(valueAt(args, ['resource', 'blob'])).toBe('file_0123456789');
    expect(valueAt(args, ['missing', 'blob'])).toBeUndefined();
    const next = withValueAt(args, ['resource', 'blob'], 'QUJD');
    expect(next).toEqual({ a: 'x', resource: { uri: 'u', blob: 'QUJD' } });
    expect(args.resource.blob).toBe('file_0123456789');
  });
});
