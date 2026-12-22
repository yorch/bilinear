import { NextResponse } from 'next/server';
import { listResponse, withScim } from '../_scim-auth';
import { SCHEMAS } from '../_scim-discovery';

export const GET = withScim('Schemas', async () =>
  NextResponse.json(listResponse(SCHEMAS.length, SCHEMAS, 1)),
);
