import { NextResponse } from 'next/server';
import type { Prisma } from '@/generated/prisma';
import { prisma } from '@/server/lib/prisma';
import {
  listResponse,
  provisioning,
  respondWithGroup,
  SCIM_TEAM_SELECT,
  teamToScim,
  withScim,
} from '../_scim-auth';
import {
  parseEqFilter,
  parseGroupName,
  parseMemberIds,
  parsePagination,
  readJsonObject,
} from '../_scim-protocol';

/**
 * SCIM 2.0 Groups collection endpoint.
 *
 * GET  /api/scim/v2/Groups — list teams for org
 * POST /api/scim/v2/Groups — create a team
 *
 * Filtering: ?filter=displayName eq "Engineering"
 * Pagination: ?startIndex=1&count=100
 */

export const GET = withScim('Groups', async (req, orgId) => {
  const { searchParams } = req.nextUrl;
  const { count, startIndex } = parsePagination(searchParams);
  const name = parseEqFilter(searchParams, 'displayName');

  const where: Prisma.TeamWhereInput = {
    archivedAt: null,
    organizationId: orgId,
    ...(name === null ? {} : { displayName: name }),
  };
  const [teams, totalResults] = await Promise.all([
    prisma.team.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: SCIM_TEAM_SELECT,
      skip: startIndex - 1,
      take: count,
      where,
    }),
    prisma.team.count({ where }),
  ]);
  return NextResponse.json(listResponse(totalResults, teams.map(teamToScim), startIndex));
});

export const POST = withScim('Groups', async (req, orgId) => {
  const body = await readJsonObject(req);
  const name = parseGroupName(body.displayName);
  const memberIds = body.members === undefined ? [] : parseMemberIds(body.members);

  const team = await provisioning.createGroup(orgId, name);
  await provisioning.addGroupMembers(orgId, team.id, memberIds);
  return respondWithGroup(orgId, team.id, 201);
});
