import { NextResponse } from 'next/server';
import { listResponse, withScim } from '../_scim-auth';
import { RESOURCE_TYPES } from '../_scim-discovery';

export const GET = withScim('ResourceTypes', async () =>
  NextResponse.json(listResponse(RESOURCE_TYPES.length, RESOURCE_TYPES, 1)),
);
