import { NextResponse } from 'next/server';
import { withScim } from '../_scim-auth';
import { SERVICE_PROVIDER_CONFIG } from '../_scim-discovery';

/** What this SCIM API supports (RFC 7643 §5); directories read it before syncing. */
export const GET = withScim('ServiceProviderConfig', async () =>
  NextResponse.json(SERVICE_PROVIDER_CONFIG),
);
