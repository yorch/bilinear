/**
 * Secrets the Playwright web servers fall back to when the runner does not set
 * them. Shared with the specs so an assertion about a secret's value checks
 * the value the server is really holding.
 */
export const E2E_JWT_SECRET =
  process.env.JWT_SECRET ?? 'e2e-test-jwt-secret-for-testing-purposes-only-32chars';
export const E2E_JWT_REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET ?? 'e2e-test-refresh-secret-for-testing-purposes-only-xyz';
