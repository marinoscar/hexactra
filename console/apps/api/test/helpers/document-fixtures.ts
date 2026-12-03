// Pictures and a document model for the formatted-document tests (E57.31, #1325): a real PNG (built here with zlib) and a real JPEG (4 by 6
// pixels, made once with Pillow), and the executive profile the owner's task produces.
import { deflateSync } from 'node:zlib';

import type { DocumentModel } from '@marinoscar/hexactra-files-agent';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b: Buffer): number => {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};

/** A real RGB PNG of `width` by `height` pixels, one colour. */
export function pngOf(width: number, height: number, rgb: [number, number, number] = [31, 56, 100]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A real baseline JPEG, 4 pixels wide and 6 high. */
export const JPEG_4X6 = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAGAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDlKKKK9Q5D/9k=',
  'base64',
);

const r = (text: string, o: { bold?: boolean; italic?: boolean; link?: string } = {}) => ({ text, bold: o.bold ?? null, italic: o.italic ?? null, link: o.link ?? null });

/** The executive profile of the owner's LinkedIn task, with a portrait (`photo`) and one evidence screenshot (`shot`). */
export function executiveProfile(photo: { file: string | null; step: number | null }, shot: { file: string | null; step: number | null } | null): DocumentModel {
  const profile = 'https://www.linkedin.com/in/jane-doe-example/';
  return {
    name: 'Jane Doe - Executive Profile',
    title: 'Jane Doe',
    subtitle: 'Chief Operating Officer, Example Logistics Corp · Chicago, Illinois',
    title_image: { ...photo, alt: 'Profile photo of Jane Doe' },
    header: 'Executive profile · Confidential',
    footer: 'Prepared by Hexactra from public sources',
    page_numbers: true,
    blocks: [
      { type: 'paragraph', text: [r('LinkedIn profile: ', { bold: true }), r(profile, { link: profile })] },
      { type: 'heading', level: 1, text: 'Summary' },
      {
        type: 'paragraph',
        text: [r('Jane Doe', { bold: true }), r(' is an operations executive with '), r('more than twenty years', { italic: true }), r(' in supply chain and logistics. She leads a 4,000-person operations organisation across North America.')],
      },
      { type: 'heading', level: 2, text: 'Highlights' },
      { type: 'bullets', numbered: null, items: ['Grew on-time delivery from 87% to 98% in three years', [r('Led the '), r('$120M', { bold: true }), r(' warehouse automation programme')], 'Board member, Example Logistics Foundation'] },
      { type: 'heading', level: 1, text: 'Experience' },
      {
        type: 'table',
        header: ['Company', 'Title', 'Dates'],
        rows: [
          ['Example Logistics Corp', 'Chief Operating Officer', 'Mar 2021 – present'],
          ['Example Logistics Corp', 'SVP, Operations', 'Jan 2017 – Feb 2021'],
          ['Sample Freight Inc.', 'VP, Network Planning', 'Jun 2011 – Dec 2016'],
          ['Demo Retail Group', 'Director, Distribution', 'Aug 2005 – May 2011'],
        ],
      },
      { type: 'heading', level: 1, text: 'Education' },
      { type: 'bullets', numbered: true, items: [[r('MBA', { bold: true }), r(', Example Business School, 2005')], [r('BSc Industrial Engineering', { bold: true }), r(', Sample State University, 1999')]] },
      { type: 'heading', level: 3, text: 'Skills' },
      { type: 'paragraph', text: 'Operations strategy, supply chain, logistics, change leadership, P&L ownership.' },
      { type: 'page_break' },
      { type: 'heading', level: 1, text: 'Evidence' },
      { type: 'paragraph', text: [r('Every fact above was read from the public pages below. ', { italic: true })] },
      {
        type: 'table',
        header: ['Source', 'Captured (UTC)'],
        rows: [
          [[r('LinkedIn profile', { link: profile })], '2026-12-03 14:02'],
          [[r('Experience section', { link: `${profile}details/experience/` })], '2026-12-03 14:03'],
        ],
      },
      ...(shot ? [{ type: 'image' as const, ...shot, alt: 'The LinkedIn profile page as captured', width: 90 }, { type: 'caption' as const, text: `Figure 1. The profile page, captured 2026-12-03 14:02 UTC from ${profile}` }] : []),
      { type: 'divider' },
      { type: 'paragraph', text: [r('Sources are public. No private data, credentials or contact details were collected.', { italic: true })] },
    ],
  };
}
