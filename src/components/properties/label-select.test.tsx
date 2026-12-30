import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearViewerTeamRoles, loadViewerTeamRoles } from '@/lib/viewer-team-roles';
import { LabelSelect } from './label-select';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-org-role', () => ({ useOrgRole: () => ({ isGuest: false }) }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => ({ labelStore: {} }) }));
const gqlQuery = vi.hoisted(() => vi.fn());
vi.mock('@/lib/graphql', () => ({ gqlMutate: vi.fn(), gqlQuery }));

describe('LabelSelect create row', () => {
  beforeEach(() => clearViewerTeamRoles());

  it('appears once it is known the viewer may write to the team', async () => {
    render(<LabelSelect labels={[]} onChange={vi.fn()} teamId="t1" value={[]} />);
    fireEvent.click(screen.getByTitle('properties.label.noLabels'));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'New' } });
    const create = () => screen.queryByRole('button', { name: 'properties.label.createLabel' });
    expect(create()).toBeNull();

    gqlQuery.mockResolvedValueOnce([{ role: 'member', teamId: 't1' }]);
    await act(() => loadViewerTeamRoles(['t1']));
    expect(create()).not.toBeNull();
  });
});
