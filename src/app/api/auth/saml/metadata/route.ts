import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { env } from '@/server/lib/env';
import { prisma } from '@/server/lib/prisma';
import { rateLimitKeyIp } from '@/server/lib/request-security';
import { checkFixedWindow } from '@/server/middleware/rate-limit';
import { SamlService } from '@/server/services/saml.service';

const samlService = new SamlService(prisma);

/** Per-IP cap (fixed one-minute window); the same numbers as `initiate`. */
const METADATA_PER_MINUTE = 20;
/** Cap on the bucket every caller shares when client IPs are unknown. */
const METADATA_PER_MINUTE_UNKNOWN_IP = 120;

// A well-formed UUID no organization has, so a miss costs the same query.
const NO_ORG_ID = '00000000-0000-0000-0000-000000000000';

/**
 * One answer for every miss — unknown key, archived or suspended workspace,
 * SAML never configured — after the same two lookups, so this public route
 * does not say which workspaces exist or how they are set up.
 */
function notFound(): NextResponse {
  return NextResponse.json({ error: 'Not found' }, { status: 404 });
}

/**
 * GET /api/auth/saml/metadata?org=<urlKey>
 *
 * Returns the SP (Service Provider) SAML metadata XML for the given org.
 * The IdP administrator needs this to configure the trust relationship.
 * Public by design (an IdP fetches it without a session), so it is throttled
 * with the same per-IP window as `initiate`.
 */
export async function GET(req: NextRequest) {
  const { ip, known } = rateLimitKeyIp(req);
  const { exceeded } = await checkFixedWindow(
    `rl:saml-metadata:${ip}`,
    known ? METADATA_PER_MINUTE : METADATA_PER_MINUTE_UNKNOWN_IP,
    60,
  );
  if (exceeded) {
    return NextResponse.json(
      { error: 'Too many attempts — try again in a minute' },
      { headers: { 'Retry-After': '60' }, status: 429 },
    );
  }

  const { searchParams } = new URL(req.url);
  const orgKey = searchParams.get('org');

  if (!orgKey) {
    return NextResponse.json({ error: 'Missing org parameter' }, { status: 400 });
  }

  const org = await prisma.organization.findUnique({
    where: { urlKey: orgKey },
  });
  const config = await samlService.getConfig(org?.id ?? NO_ORG_ID);

  if (!org || org.archivedAt || org.suspendedAt || !config) {
    return notFound();
  }

  const appUrl = env.APP_URL;
  const spEntityId = `${appUrl}/api/auth/saml/metadata?org=${orgKey}`;
  const acsUrl = `${appUrl}/api/auth/saml/callback`;

  const xml = samlService.generateSpMetadata(org.id, spEntityId, acsUrl);

  return new NextResponse(xml, {
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/xml; charset=utf-8',
    },
  });
}
