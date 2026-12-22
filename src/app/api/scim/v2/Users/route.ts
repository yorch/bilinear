import { NextResponse } from 'next/server';
import { isValidEmail } from '@/server/lib/email-address';
import { prisma } from '@/server/lib/prisma';
import {
  listResponse,
  provisioning,
  respondWithUser,
  SCIM_USER_SELECT,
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
  }
  if (name) {
    await provisioning.renameUser(orgId, user.id, name);
  }
  return respondWithUser(orgId, user.id, 201);
});
