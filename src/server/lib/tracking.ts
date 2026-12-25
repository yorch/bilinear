import type { ProductAnalyticsConfig } from '@/lib/tracking/posthog';
import { config } from '@/server/config';
import type { ConfigReader } from '@/server/config/reader';
import { childLogger } from '@/server/lib/logger';
import type { AccessTokenPayload } from './jwt';

const log = childLogger({ module: 'tracking' });

/**
 * Whether, and to whom, a page may report usage. Resolved per request, so ids
 * entered in the admin console apply from the next page load.
 *
 * Any doubt means no: an unreadable setting must neither break the page nor
 * override a workspace's opt-out.
 */
async function resolveOrNull<T>(resolve: () => Promise<T | null>): Promise<T | null> {
  try {
    return await resolve();
  } catch (err) {
    log.warn({ err }, 'Could not resolve usage tracking settings; not tracking');
    return null;
  }
}

/** PostHog for the signed-in app. Null when off, opted out or impersonating. */
export function getProductAnalytics(
  claim: Pick<AccessTokenPayload, 'impersonatorId' | 'orgId'> | null,
  reader: ConfigReader = config,
): Promise<ProductAnalyticsConfig | null> {
  return resolveOrNull(async () => {
    // An operator looking around as someone is not that person using the app.
    if (!claim?.orgId || claim.impersonatorId) {
      return null;
    }
    const key = await reader.get<string>('tracking.posthogKey');
    if (!key || !(await reader.getBoolean('tracking.workspaceEnabled', { orgId: claim.orgId }))) {
      return null;
    }
    return {
      host: await reader.get<string>('tracking.posthogHost'),
      key,
      sessionReplay: await reader.getBoolean('tracking.posthogSessionReplay'),
    };
  });
}

/**
 * The Google Analytics id for a public page. `orgId` is the workspace that
 * publishes the page, if one does: its opt-out covers its visitors too.
 */
export function getWebAnalyticsId(
  { impersonating = false, orgId }: { impersonating?: boolean; orgId?: string },
  reader: ConfigReader = config,
): Promise<string | null> {
  return resolveOrNull(async () => {
    const id = impersonating ? '' : await reader.get<string>('tracking.gaMeasurementId');
    if (!id || (orgId && !(await reader.getBoolean('tracking.workspaceEnabled', { orgId })))) {
      return null;
    }
    return id;
  });
}
