// The pixel size of a PNG or JPEG picture, read from its header (E57.31, #1325): what the document writer needs to keep a picture's aspect
// ratio. Nothing is decoded: PNG's IHDR chunk, and JPEG's start-of-frame marker found by walking the markers. Anything else is null.
export type ImageKind = 'png' | 'jpeg';

export interface ImageSize {
  kind: ImageKind;
  width: number;
  height: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The most pixels on a side a picture may claim: a header that says more is not believed. */
const MAX_SIDE = 65_535;

const sane = (kind: ImageKind, width: number, height: number): ImageSize | null => (width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE ? { kind, width, height } : null);

function pngSize(b: Buffer): ImageSize | null {
  if (b.length < 24 || !b.subarray(0, 8).equals(PNG_SIGNATURE) || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return sane('png', b.readUInt32BE(16), b.readUInt32BE(20));
}

/** Start-of-frame markers: baseline, extended, progressive and lossless (not DHT C4, JPG C8 or DAC CC). */
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegSize(b: Buffer): ImageSize | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2; // no length
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of image or scan data before a frame header
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    if (SOF.has(marker)) {
      if (i + 9 > b.length) return null;
      return sane('jpeg', b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
    }
    i += 2 + len;
  }
  return null;
}

/** The kind and size of a PNG or JPEG picture; null for anything else, or a header that cannot be read. */
export function imageSize(bytes: Buffer): ImageSize | null {
  return pngSize(bytes) ?? jpegSize(bytes);
}
