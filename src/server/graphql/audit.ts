import type { AuditAction } from '../services/audit-log.service';
import type { GraphQLContext } from './context';

/**
 * Record an audit entry for the current caller. Never awaited and never fails
 * the mutation: `AuditLogService.log` swallows its own errors. Metadata must
 * not carry secrets.
 */
export function audit(
  ctx: GraphQLContext,
  action: AuditAction,
  resourceType: string,
  resourceId: string,
  metadata: Record<string, unknown> = {},
): void {
  void ctx.services.auditLog.log({
    action,
    ipAddress: ctx.clientIp,
    metadata,
    orgId: ctx.orgId as string,
    resourceId,
    resourceType,
    userId: ctx.userId,
  });
}
