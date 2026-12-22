import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
const net = vi.hoisted(() => ({ enter: vi.fn(), gql: vi.fn(), gqlQuery: vi.fn() }));
vi.mock('@/lib/graphql', async original => ({
  ...(await original<typeof import('@/lib/graphql')>()),
  gql: net.gql,
  gqlQuery: net.gqlQuery,
}));
vi.mock('@/hooks/use-organization-switch', () => ({ enterWorkspace: net.enter }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/auth/onboarding-form', () => ({
  OnboardingForm: ({ onCreated }: { onCreated: (o: { name: string; urlKey: string }) => void }) => (
    <button onClick={() => onCreated({ name: 'Acme', urlKey: 'acme' })} type="button">
      create-workspace
    </button>
  ),
}));

import { OnboardingFlow } from './onboarding-flow';

const base = { backTo: null, defaultName: '', email: null, host: 'localhost', invites: [] };

describe('OnboardingFlow resume', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/onboarding');
    net.gql.mockReset().mockResolvedValue({ data: {} });
    net.gqlQuery.mockReset().mockResolvedValue([{ id: 't1', name: 'Core' }]);
  });

  it('writes the step and workspace into the URL as the flow advances', () => {
    render(<OnboardingFlow {...base} />);
    fireEvent.click(screen.getByText('create-workspace'));
    expect(window.location.search).toBe('?org=acme&step=team');
    fireEvent.click(screen.getByRole('button', { name: 'auth.setup.skip' }));
    expect(window.location.search).toBe('?org=acme&step=invite');
  });

  it('restores step 2 after a reload instead of the create-workspace form', () => {
    render(<OnboardingFlow {...base} resume={{ name: 'Acme', step: 'team', urlKey: 'acme' }} />);
    expect(screen.queryByText('create-workspace')).toBeNull();
    expect(screen.getByLabelText('auth.setup.teamName')).toBeTruthy();
  });

  it('restores step 3', () => {
    render(<OnboardingFlow {...base} resume={{ name: 'Acme', step: 'invite', urlKey: 'acme' }} />);
    expect(screen.getByLabelText('auth.setup.inviteLabel')).toBeTruthy();
  });

  it('invites into the first team unless it is unticked', async () => {
    render(<OnboardingFlow {...base} resume={{ name: 'Acme', step: 'invite', urlKey: 'acme' }} />);
    expect(await screen.findByLabelText('Core')).toBeChecked();
    fireEvent.change(screen.getByLabelText('auth.setup.inviteLabel'), {
      target: { value: 'new@x.com' },
    });
    fireEvent.submit(screen.getByLabelText('auth.setup.inviteLabel').closest('form') as Element);
    await waitFor(() =>
      expect(net.gql).toHaveBeenCalledWith(expect.stringContaining('organizationInviteCreate'), {
        email: 'new@x.com',
        role: 'member',
        teamIds: ['t1'],
      }),
    );
  });

  it('offers a waiting invitation before creating a workspace', async () => {
    net.gqlQuery.mockResolvedValue({ organization: { urlKey: 'beta' } });
    render(<OnboardingFlow {...base} invites={[{ id: 'i1', organizationName: 'Beta' }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'auth.pendingInvites.join: Beta' }));
    await waitFor(() => expect(net.enter).toHaveBeenCalled());
    expect(net.gqlQuery).toHaveBeenCalledWith(
      expect.stringContaining('organizationInviteAccept'),
      { id: 'i1' },
      'organizationInviteAccept',
    );
  });
});
