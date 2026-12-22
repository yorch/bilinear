import { beforeEach, describe, expect, it, vi } from 'vitest';

const findUnique = vi.fn();
vi.mock('@/server/lib/prisma', () => ({
  prisma: { publicRoadmap: { findUnique: (...a: unknown[]) => findUnique(...a) } },
}));
vi.mock('@/lib/i18n/server', () => ({
  getServerTranslations: async () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/roadmap/public-roadmap-view', () => ({ PublicRoadmapView: () => null }));

import { generateMetadata } from './page';

const ROADMAP = {
  enabled: true,
  organization: { archivedAt: null, suspendedAt: null },
  title: 'Secret plans',
};
const metadata = () =>
  generateMetadata({
    params: Promise.resolve({ slug: 'acme' }),
    searchParams: Promise.resolve({}),
  });

describe('public roadmap metadata', () => {
  beforeEach(() => findUnique.mockReset());

  it('uses the title of a published roadmap', async () => {
    findUnique.mockResolvedValue(ROADMAP);
    expect(await metadata()).toEqual({ title: 'Secret plans' });
  });

  it('does not reveal the title of a disabled one', async () => {
    findUnique.mockResolvedValue({ ...ROADMAP, enabled: false });
    expect(await metadata()).toEqual({ title: 'meta.roadmapNotFound' });
  });
});
