import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { PublicRoadmapView } from '@/components/roadmap/public-roadmap-view';
import { WebAnalytics } from '@/components/tracking/web-analytics';
import { getServerTranslations } from '@/lib/i18n/server';
import { prisma } from '@/server/lib/prisma';
import { getWebAnalyticsId } from '@/server/lib/tracking';
import {
  isRoadmapUnlockTokenValid,
  RoadmapService,
  roadmapUnlockCookieName,
} from '@/server/services/roadmap.service';

interface Props {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ error?: string }>;
}

const roadmapService = new RoadmapService(prisma);

/** Shared by the metadata and the page, so a hidden roadmap's title stays hidden too. */
const getRoadmapBySlug = cache((slug: string) => roadmapService.findLiveBySlug(slug));

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const roadmap = await getRoadmapBySlug(slug);
  if (!roadmap) {
    const { t } = await getServerTranslations();
    return { title: t('meta.roadmapNotFound') };
  }
  return { title: roadmap.title };
}

export default async function PublicRoadmapPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { error } = await searchParams;

  const roadmap = await getRoadmapBySlug(slug);

  if (!roadmap) {
    notFound();
  }

  // The password is entered via POST /roadmap/[slug]/unlock, which sets this
  // cookie; it is never accepted from the URL.
  const unlocked =
    !roadmap.passwordHash ||
    isRoadmapUnlockTokenValid(
      (await cookies()).get(roadmapUnlockCookieName(slug))?.value,
      slug,
      roadmap.passwordHash,
    );
  const requiresPassword = !unlocked;
  const projects = requiresPassword
    ? []
    : await roadmapService.getRoadmapProjects(roadmap.organizationId);

  const measurementId = await getWebAnalyticsId({ orgId: roadmap.organizationId });

  return (
    <>
      {measurementId && <WebAnalytics measurementId={measurementId} />}
      <PublicRoadmapView
        passwordError={error === 'rate' ? 'rate' : error ? 'wrong' : false}
        projects={projects}
        requiresPassword={requiresPassword}
        // Named fields only: everything passed here is serialized into the page.
        roadmap={{ description: roadmap.description, slug: roadmap.slug, title: roadmap.title }}
      />
    </>
  );
}
