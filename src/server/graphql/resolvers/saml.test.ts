import { describe, expect, it, vi } from 'vitest';
import { createMockContext } from '@/test/context-mock';
import { samlResolvers } from './saml';

const STORED = {
  emailAttribute: 'email',
  enabled: true,
  id: 's',
  idpCert: 'OLD',
  idpEntityId: 'x',
  idpSsoUrl: 'https://idp.example.com/sso',
  jitProvisioning: true,
  nameAttribute: 'name',
  ssoEnforced: false,
};

describe('samlConfigurationSave audit entry', () => {
  it.each([
    ['saml.configured', STORED, { ...STORED, idpCert: 'NEW' }, ['idpCert']],
    ['saml.enabled', { ...STORED, enabled: false }, STORED, ['enabled']],
    ['saml.disabled', STORED, { ...STORED, enabled: false }, ['enabled']],
  ])('is %s and names what changed', async (action, before, after, changed) => {
    const ctx = createMockContext({ orgRole: 'owner' });
    ctx.prisma.samlConfiguration.findUnique.mockResolvedValue(before);
    vi.spyOn(ctx.services.saml, 'saveConfig').mockResolvedValue(after as never);
    const log = vi.spyOn(ctx.services.auditLog, 'log').mockResolvedValue();

    await samlResolvers.Mutation.samlConfigurationSave(null, { input: STORED }, ctx as never);

    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ action, metadata: expect.objectContaining({ changed }) }),
    );
  });
});
