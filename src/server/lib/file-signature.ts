export interface FileSignature {
  ext: 'gif' | 'jpg' | 'pdf' | 'png' | 'webp';
  mimeType: string;
}

/** What a file is, going by its first bytes. Null for anything we don't accept. */
export function sniffFileType(head: Uint8Array): FileSignature | null {
  const text = Buffer.from(head).toString('latin1');
  if (text.startsWith('\x89PNG\r\n\x1a\n')) {
    return { ext: 'png', mimeType: 'image/png' };
  }
  if (text.startsWith('\xff\xd8\xff')) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  if (text.startsWith('GIF87a') || text.startsWith('GIF89a')) {
    return { ext: 'gif', mimeType: 'image/gif' };
  }
  if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  // Readers accept a little junk before the header, and some writers put it there.
  if (text.slice(0, 1024).includes('%PDF-')) {
    return { ext: 'pdf', mimeType: 'application/pdf' };
  }
  return null;
}
