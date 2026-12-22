import { describe, expect, it } from 'vitest';
import { sniffFileType } from './file-signature';

const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));

describe('sniffFileType', () => {
  it.each([
    ['png', '\x89PNG\r\n\x1a\n....'],
    ['jpg', '\xff\xd8\xff\xe1Exif'],
    ['gif', 'GIF89a..'],
    ['webp', 'RIFF\x10\x00\x00\x00WEBPVP8 '],
    ['pdf', '%PDF-1.7'],
    ['pdf', '\n\n%PDF-1.4'],
  ])('recognises %s', (ext, head) => {
    expect(sniffFileType(bytes(head))?.ext).toBe(ext);
  });

  it.each(['', 'hello', '<svg/>', 'RIFF\x10\x00\x00\x00WAVEfmt ', '\x89PNG'])(
    'does not recognise %j',
    head => {
      expect(sniffFileType(bytes(head))).toBeNull();
    },
  );
});
