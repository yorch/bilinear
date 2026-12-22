import { prisma } from '@/server/lib/prisma';
import { LastOwnerError } from '@/server/services/organization.service';
import { provisioning, respondWithUser, scimError, withScim } from '../../_scim-auth';
import { parseActive, parseName, parseOperations, readJsonObject } from '../../_scim-protocol';

/**
 * SCIM 2.0 User individual resource endpoint.
 *
 * GET    /api/scim/v2/Users/:id — fetch a user
 * PUT    /api/scim/v2/Users/:id — replace user attributes
 * PATCH  /api/scim/v2/Users/:id — partial update (Operations array)
 * DELETE /api/scim/v2/Users/:id — deprovision user (soft)
 */

type Params = { id: string };

async function isMember(orgId: string, userId: string): Promise<boolean> {
  const row = await prisma.organizationMember.findUnique({
    select: { id: true },
    where: { organizationId_userId: { organizationId: orgId, userId } },
  });
  return row !== null;
}

/**
 * Deprovision a user from this org, shared by PUT/PATCH (`active: false`) and
 * DELETE. Never touches `user.active` — that is global; SCIM (de)activation is
 * org-scoped. Returns a SCIM error Response, or null on success.
 */
async function deactivateUser(orgId: string, userId: string): Promise<Response | null> {
  try {
    await provisioning.removeUser(orgId, userId);
    return null;
  } catch (err) {
    if (err instanceof LastOwnerError) {
      // 400 rather than 500: the IdP asked for something the workspace's own
      // invariants forbid, and repeating the request won't help.
      return scimError(400, err.message);
    }
    throw err;
  }
}

/**
 * The shared body of PUT and PATCH: apply `active`, then the name.
 *
 * A non-member is a 404, with two exceptions. `active: true` legitimately names
 * someone with **no** membership row — deprovisioning deletes it outright, and
 * re-activation is how it comes back. And someone this directory managed before
 * is reported as the inactive user they are, so a repeated deactivation succeeds. Re-provisioning
 * is not a new privilege: `POST /Users` already lets an org's SCIM token add an
 * arbitrary address to that org, and this reaches the same set of people by id
 * instead of by email.
 */
async function updateUser(
  orgId: string,
  userId: string,
  { active, name }: { active: boolean | undefined; name: string | undefined },
): Promise<Response> {
  if (!(await isMember(orgId, userId))) {
    const exists =
      active === true &&
      (await prisma.user.findUnique({ select: { id: true }, where: { id: userId } }));
    if (!exists) {
      return respondWithKnownUser(orgId, userId);
    }
    await provisioning.addUser(orgId, userId);
  } else if (active === false) {
    const failure = await deactivateUser(orgId, userId);
    if (failure) {
      return failure;
    }
  }
  if (name) {
    await provisioning.renameUser(orgId, userId, name);
  }
  return respondWithUser(orgId, userId);
}

/** A non-member, but only one this org's directory added or removed itself. */
async function respondWithKnownUser(orgId: string, userId: string): Promise<Response> {
  return (await provisioning.hasManagedUser(orgId, userId))
    ? respondWithUser(orgId, userId)
    : scimError(404, 'User not found');
}

export const GET = withScim<Params>('Users/:id', async (_req, orgId, { id }) =>
  (await isMember(orgId, id)) ? respondWithUser(orgId, id) : respondWithKnownUser(orgId, id),
);

export const PUT = withScim<Params>('Users/:id', async (req, orgId, { id }) => {
  const body = await readJsonObject(req);
  return updateUser(orgId, id, {
    active: parseActive(body.active),
    name: parseName(body.name) ?? parseName(body.displayName),
  });
});

export const PATCH = withScim<Params>('Users/:id', async (req, orgId, { id }) => {
  let active: boolean | undefined;
  let name: string | undefined;
  let displayName: string | undefined;
  for (const { op, path, value } of parseOperations(await readJsonObject(req))) {
    if (path === 'active') {
      // Removing the attribute re-enables the user (active defaults to true).
      active = op === 'remove' ? true : parseActive(value);
    } else if ((path === 'name' || path === 'name.formatted') && op !== 'remove') {
      name = parseName(value);
    } else if (path === 'displayname' && op !== 'remove') {
      displayName = parseName(value);
    }
    // Other attributes (titles, phone numbers, …) are not stored here.
  }
  return updateUser(orgId, id, { active, name: name ?? displayName });
});

export const DELETE = withScim<Params>('Users/:id', async (_req, orgId, { id }) => {
  // No membership pre-check: "already gone" is success, and a 404 here made
  // that idempotency unreachable from the endpoint IdPs retry the most.
  const failure = await deactivateUser(orgId, id);
  return failure ?? new Response(null, { status: 204 });
});
