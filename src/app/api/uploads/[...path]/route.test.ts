import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const dir = `${require('node:os').tmpdir()}/bilinear-uploads-test-${process.pid}`;
  process.env.UPLOAD_DIR = dir;
  return { dir, findByKeyInOrg: vi.fn() };
});
vi.mock('@/server/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/server/middleware/auth', () => ({
  requireAuthContext: async () => ({ ctx: { orgId: 'org-a', userId: 'user-a' } }),
}));
vi.mock('@/server/services/file.service', () => ({
  FileService: class {
    findByKeyInOrg = h.findByKeyInOrg;
  },
}));

import { GET } from './route';

mkdirSync(h.dir, { recursive: true });
writeFileSync(`${h.dir}/a.svg`, '<svg/>');
writeFileSync(`${h.dir}/a.png`, 'png');
afterAll(() => rmSync(h.dir, { force: true, recursive: true }));

const get = (name: string) =>
  GET(new NextRequest(`http://localhost:3000/api/uploads/${name}`), {
    params: Promise.resolve({ path: [name] }),
  });

describe('GET /api/uploads', () => {
  beforeEach(() => {
    h.findByKeyInOrg.mockReset();
    h.findByKeyInOrg.mockResolvedValue({ name: 'a.png' });
  });

  it('makes the browser download an SVG, which could carry script', async () => {
    h.findByKeyInOrg.mockResolvedValue({ name: 'logo\r\nSet-Cookie: x=1.svg' });
    const res = await get('a.svg');
    expect(res.status).toBe(200);
    const disposition = res.headers.get('content-disposition') ?? '';
    expect(disposition).toMatch(/^attachment; /);
    // The name is user-supplied: a line break in it must not reach the header.
    expect(disposition).not.toMatch(/[\r\n]|%0D|%0A/i);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('shows a plain image inline', async () => {
    const res = await get('a.png');
    expect(res.headers.get('content-disposition')).toBeNull();
    expect(res.headers.get('content-type')).toBe('image/png');
  });

  it('answers 404 for a file the caller’s org does not own, though it exists', async () => {
    h.findByKeyInOrg.mockResolvedValue(null);
    expect((await get('a.png')).status).toBe(404);
    expect(h.findByKeyInOrg).toHaveBeenCalledWith('a.png', 'org-a', 'user-a');
  });
});
