import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { prisma } from '@/server/lib/prisma';
import { redis } from '@/server/lib/redis';
import { bindRequestContext, withRequestContext } from '@/server/lib/request-context';
import { UUID_RE } from '@/server/lib/uuid';
import { AuditLogService } from '@/server/services/audit-log.service';
import { ScimService } from '@/server/services/scim.service';
import { ScimProvisioningService } from '@/server/services/scim-provisioning.service';
import { SyncService } from '@/server/services/sync.service';
import { ScimPayloadTooLargeError, ScimRequestError } from './_scim-protocol';

const scimService = new ScimService(prisma);

export const provisioning = new ScimProvisioningService(
  prisma,
  new SyncService(prisma, redis),
  new AuditLogService(prisma),
);

export function scimError(status: number, detail: string, scimType?: string): Response {
  return NextResponse.json(
    {
      detail,
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      ...(scimType ? { scimType } : {}),
      status: String(status),
    },
    { status },
  );
}

/**
 * Wrap a SCIM handler: authenticate the Bearer token, hand over the org it
 * belongs to, and answer a `ScimRequestError` as a 400. `P` is the route's
 * dynamic params; an `id` that is not a UUID is a 404 before any query, because
 * Postgres rejects it as a cast error.
 */
export function withScim<P extends { id?: string; rest?: string[] } = Record<string, never>>(
  route: string,
  handler: (req: NextRequest, orgId: string, params: P) => Promise<Response>,
) {
  return withRequestContext(
    `scim/${route}`,
    async (req: NextRequest, { params }: { params: Promise<P> | undefined }) => {
      const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
      if (!bearer) {
        return scimError(401, 'Missing Bearer token');
      }
      const auth = await scimService.authenticateScimToken(bearer);
      if (!auth) {
        return scimError(401, 'Invalid token');
      }
      bindRequestContext({ orgId: auth.orgId });

      // Next passes no params at all to a route without a dynamic segment.
      const resolved = (await params) ?? ({} as P);
      if (resolved.id !== undefined && !UUID_RE.test(resolved.id)) {
        return scimError(404, 'Resource not found');
      }
      try {
        return await handler(req, auth.orgId, resolved);
      } catch (err) {
        if (err instanceof ScimPayloadTooLargeError) {
          return scimError(413, err.message);
        }
        if (err instanceof ScimRequestError) {
          return scimError(400, err.message, err.scimType);
        }
        throw err;
      }
    },
  );
}

export const SCIM_USER_SELECT = {
  active: true,
  createdAt: true,
  displayName: true,
  email: true,
  id: true,
  updatedAt: true,
} as const;

/**
 * Map a Prisma User row to a SCIM 2.0 User resource object.
 *
 * `active` is relative to the org asking: deactivating someone removes their
 * membership and leaves the global `User.active` alone, so a non-member reads
 * as inactive whatever the account's own flag says.
 */
export function userToScim(
  user: {
    active: boolean;
    createdAt: Date;
    displayName: string | null;
    email: string;
    id: string;
    updatedAt: Date;
  },
  isMember: boolean,
) {
  return {
    active: isMember && user.active,
    displayName: user.displayName ?? user.email,
    emails: [{ primary: true, value: user.email }],
    id: user.id,
    meta: {
      created: user.createdAt.toISOString(),
      lastModified: user.updatedAt.toISOString(),
      resourceType: 'User',
    },
    name: { formatted: user.displayName ?? user.email },
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    userName: user.email,
  };
}

/**
 * An inactive SCIM User built only from what the directory submitted, for an
 * account this org has no claim on: no stored name and no timestamps.
 */
export function stagedUserToScim(id: string, email: string, name: string | undefined) {
  return {
    active: false,
    displayName: name ?? email,
    emails: [{ primary: true, value: email }],
    id,
    meta: { resourceType: 'User' },
    name: { formatted: name ?? email },
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    userName: email,
  };
}

/** The user as this org sees them after a write. */
export async function respondWithUser(
  orgId: string,
  userId: string,
  status = 200,
): Promise<Response> {
  const user = await prisma.user.findUnique({
    select: {
      ...SCIM_USER_SELECT,
      orgMemberships: { select: { id: true }, where: { organizationId: orgId } },
    },
    where: { id: userId },
  });
  if (!user) {
    return scimError(404, 'User not found');
  }
  return NextResponse.json(userToScim(user, user.orgMemberships.length > 0), { status });
}

type ScimMember = { displayName: string | null; email: string; id: string };

/** Everything `teamToScim` needs, members included. */
export const SCIM_TEAM_SELECT = {
  createdAt: true,
  displayName: true,
  id: true,
  memberships: { select: { user: { select: { displayName: true, email: true, id: true } } } },
  updatedAt: true,
} as const;

/**
 * Map a Prisma Team row to a SCIM 2.0 Group resource object.
 */
export function teamToScim(team: {
  createdAt: Date;
  displayName: string;
  id: string;
  memberships: { user: ScimMember }[];
  updatedAt: Date;
}) {
  return {
    displayName: team.displayName,
    id: team.id,
    members: team.memberships.map(({ user }) => ({
      display: user.displayName ?? user.email,
      value: user.id,
    })),
    meta: {
      created: team.createdAt.toISOString(),
      lastModified: team.updatedAt.toISOString(),
      resourceType: 'Group',
    },
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
  };
}

/** A live team of this org, with its members. */
export function findGroup(orgId: string, teamId: string) {
  return prisma.team.findFirst({
    select: SCIM_TEAM_SELECT,
    where: { archivedAt: null, id: teamId, organizationId: orgId },
  });
}

export async function respondWithGroup(
  orgId: string,
  teamId: string,
  status = 200,
): Promise<Response> {
  const team = await findGroup(orgId, teamId);
  return team ? NextResponse.json(teamToScim(team), { status }) : scimError(404, 'Group not found');
}

export function listResponse(totalResults: number, resources: unknown[], startIndex: number) {
  return {
    itemsPerPage: resources.length,
    Resources: resources,
    schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
    startIndex,
    totalResults,
  };
}
