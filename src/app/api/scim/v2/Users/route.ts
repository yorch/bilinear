import { NextResponse } from 'next/server';
import { isValidEmail } from '@/server/lib/email-address';
import { prisma } from '@/server/lib/prisma';
import {
  listResponse,
  provisioning,
  respondWithUser,
  SCIM_USER_SELECT,
  stagedUserToScim,
  userToScim,
  withScim,
} from '../_scim-auth';
import {
  parseActive,
  parseEqFilter,
  parseName,
  parsePagination,
  readJsonObject,
  ScimRequestError,
} from '../_scim-protocol';

/**
 * SCIM 2.0 Users collection endpoint.
 *
 * GET  /api/scim/v2/Users — list org members
 * POST /api/scim/v2/Users — provision a user (create if new, add to org)
 *
 * Filtering: ?filter=userName eq "email@example.com"
 * Pagination: ?startIndex=1&count=100
 */

/** A member of this org, or someone its directory added or removed before. */
async function isKnownToOrg(orgId: string, userId: string): Promise<boolean> {
  const member = await prisma.organizationMember.findUnique({
    select: { id: true },
    where: { organizationId_userId: { organizationId: orgId, userId } },
  });
  return member !== null || (await provisioning.hasManagedUser(orgId, userId));
}

export const GET = withScim('Users', async (req, orgId) => {
  const { searchParams } = req.nextUrl;
  const { count, startIndex } = parsePagination(searchParams);
  // Emails are stored lower-cased.
  const email = parseEqFilter(searchParams, 'userName')?.trim().toLowerCase();

  const where = {
    organizationId: orgId,
    ...(email === undefined ? {} : { user: { email } }),
  };
  const [members, totalResults] = await Promise.all([
    prisma.organizationMember.findMany({
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { user: { select: SCIM_USER_SELECT } },
      skip: startIndex - 1,
      take: count,
      where,
    }),
    prisma.organizationMember.count({ where }),
  ]);
  const resources = members.map(m => userToScim(m.user, true));
  return NextResponse.json(listResponse(totalResults, resources, startIndex));
});

export const POST = withScim('Users', async (req, orgId) => {
  const body = await readJsonObject(req);
  const email = typeof body.userName === 'string' ? body.userName.trim().toLowerCase() : '';
  if (!isValidEmail(email)) {
    throw new ScimRequestError('userName must be an email address');
  }
  const name = parseName(body.name) ?? parseName(body.displayName);
  const active = parseActive(body.active);

  const user = await provisioning.findOrCreateUser(email, name);
  // Someone provisioned as inactive gets an account but no access; a later
  // `active: true` admits them by id.
  if (active !== false) {
    await provisioning.addUser(orgId, user.id);
  } else if (!(await isKnownToOrg(orgId, user.id))) {
    // `User` is global, so the address may belong to an account in some other
    // workspace. Answering with the stored row would let any org's SCIM token
    // look up the name and creation date of every account in the deployment,
    // one address at a time, without admitting anyone or leaving a trace. So
    // the answer is built from what the directory itself sent, plus the id it
    // needs for a later `active: true`, and the lookup is put on the record.
    provisioning.recordStagedUser(orgId, user.id, email);
    return NextResponse.json(stagedUserToScim(user.id, email, name), { status: 201 });
  }
  if (name) {
    await provisioning.renameUser(orgId, user.id, name);
  }
  return respondWithUser(orgId, user.id, 201);
});
