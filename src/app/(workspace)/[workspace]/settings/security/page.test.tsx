import { act, fireEvent, render, screen } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';
import SecuritySettingsPage from './page';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-document-title', () => ({ useDocumentTitle: () => {} }));
const { gqlQuery, nav, storeHolder } = vi.hoisted(() => ({
  gqlQuery: vi.fn(),
  nav: { search: '' },
  storeHolder: {} as { current: RootStore },
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ workspace: 'acme' }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));
vi.mock('@/hooks/use-formatters', () => ({ useFormatters: () => ({ formatDate: String }) }));
vi.mock('@/lib/graphql', () => ({ gqlMutate: vi.fn(), gqlQuery, isGqlErrorCode: () => false }));

const CONFIG = {
  emailAttribute: 'email',
  enabled: true,
  id: 's',
  idpCertExpiresAt: '2046-01-01T00:00:00Z',
  idpEntityId: 'https://idp.test/entity',
  idpSsoUrl: 'https://idp.test/sso',
  jitProvisioning: true,
  nameAttribute: 'name',
  ssoEnforced: false,
  updatedAt: '2026-01-01T00:00:00Z',
};

async function renderAs(role: string) {
  runInAction(() => {
    storeHolder.current.userStore.upsertMany([{ id: 'me' } as never]);
    storeHolder.current.userStore.setCurrentUserId('me');
    storeHolder.current.organizationMemberStore.pool.set('m1', {
      id: 'm1',
      role,
      userId: 'me',
    } as never);
  });
  await act(async () => {
    render(<SecuritySettingsPage />);
  });
}

const button = (name: string) => screen.queryByRole('button', { name });

describe('security settings', () => {
  beforeEach(() => {
    // jsdom has neither.
    HTMLDialogElement.prototype.showModal = vi.fn();
    HTMLDialogElement.prototype.close = vi.fn();
    nav.search = '';
    storeHolder.current = new RootStore();
    gqlQuery.mockReset();
    gqlQuery.mockImplementation(async (_q, _v, field) =>
      field === 'samlConfiguration' ? CONFIG : [],
    );
  });

  it('shows an admin the SAML settings, but nothing to change them with', async () => {
    await renderAs('admin');
    expect(screen.getByText('settings.security.samlOwnerOnly')).toBeInTheDocument();
    expect(screen.getByDisplayValue(CONFIG.idpSsoUrl)).toBeDisabled();
    for (const toggle of screen.getAllByRole('switch')) {
      expect(toggle).toBeDisabled();
    }
    expect(button('settings.security.saveConfiguration')).toBeNull();
    expect(button('settings.security.remove')).toBeNull();
    expect(screen.getByRole('link', { name: 'settings.security.testSso' })).toBeInTheDocument();
  });

  it('lets an owner edit, and tests without signing in', async () => {
    await renderAs('owner');
    expect(screen.queryByText('settings.security.samlOwnerOnly')).toBeNull();
    expect(screen.getByDisplayValue(CONFIG.idpSsoUrl)).toBeEnabled();
    expect(button('settings.security.saveConfiguration')).toBeEnabled();
    expect(screen.getByRole('link', { name: 'settings.security.testSso' })).toHaveAttribute(
      'href',
      '/api/auth/saml/initiate?org=acme&test=1',
    );
  });

  it.each([
    ['member', 'settings.security.testSsoPassed'],
    ['stranger', 'settings.security.testSsoStranger'],
    ['issuer', 'settings.security.testSsoFailed.issuer'],
  ])('reports a test that ended in %s', async (result, message) => {
    nav.search = `ssoTest=${result}`;
    await renderAs('owner');
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it('lets only an owner test before SSO is enabled', async () => {
    gqlQuery.mockImplementation(async (_q, _v, field) =>
      field === 'samlConfiguration' ? { ...CONFIG, enabled: false } : [],
    );
    await renderAs('admin');
    expect(screen.queryByRole('link', { name: 'settings.security.testSso' })).toBeNull();
    expect(screen.getByText('settings.security.testSsoOwnerOnly')).toBeInTheDocument();
  });

  it.each([
    ['certificate_invalid', 'settings.security.idpCertInvalid'],
    ['enforce_untested', 'settings.security.enforceSsoNeedsTest'],
    ['sso_url', 'settings.security.idpSsoUrlInvalid'],
  ])('puts a save refused for %s on the form', async (reason, message) => {
    await renderAs('owner');
    gqlQuery.mockRejectedValue(Object.assign(new Error('no'), { extensions: { reason } }));
    await act(async () => {
      fireEvent.click(button('settings.security.saveConfiguration') as HTMLElement);
    });
    expect(screen.getByRole('alert')).toHaveTextContent(message);
  });

  it('asks before replacing enforced settings with untested ones, then saves them', async () => {
    const stored = { ...CONFIG, connectionProven: true, ssoEnforced: true };
    const saves: Array<{ untestedConfirmed?: boolean }> = [];
    gqlQuery.mockImplementation(async (_q, v, field) => {
      if (field !== 'samlConfigurationSave') {
        return field === 'samlConfiguration' ? stored : [];
      }
      saves.push(v.input);
      if (!v.input.untestedConfirmed) {
        throw Object.assign(new Error('no'), {
          extensions: { reason: 'enforced_change_untested' },
        });
      }
      return { configuration: { ...stored, connectionProven: false }, success: true };
    });
    await renderAs('owner');
    expect(screen.queryByText('settings.security.enforcedUnproven')).toBeNull();
    await act(async () => {
      fireEvent.click(button('settings.security.saveConfiguration') as HTMLElement);
    });
    expect(screen.getByText('settings.security.enforcedChangeConfirm')).toBeInTheDocument();
    expect(saves.map(s => s.untestedConfirmed)).toEqual([false]);

    await act(async () => {
      fireEvent.click(screen.getByText('settings.security.enforcedChangeSave'));
    });
    expect(saves.map(s => s.untestedConfirmed)).toEqual([false, true]);
    expect(screen.getByText('settings.security.enforcedUnproven')).toBeInTheDocument();
  });

  it('stops enforcing when SSO is switched off', async () => {
    gqlQuery.mockImplementation(async (_q, _v, field) =>
      field === 'samlConfiguration' ? { ...CONFIG, ssoEnforced: true } : [],
    );
    await renderAs('owner');
    const enforce = screen.getByRole('switch', { name: /enforceSso/ });
    expect(enforce).toBeChecked();
    fireEvent.click(screen.getByRole('switch', { name: /enableSamlSso/ }));
    expect(enforce).not.toBeChecked();
    expect(enforce).toBeDisabled();
  });
});
