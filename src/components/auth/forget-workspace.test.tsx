import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const table = (rows: object[] = []) => ({ clear: vi.fn(), toArray: async () => rows });
const { db } = vi.hoisted(() => ({ db: {} as Record<string, unknown> }));
vi.mock('@/lib/db', () => ({ db }));

import { ForgetWorkspace } from './forget-workspace';

describe('ForgetWorkspace', () => {
  const issues = table();
  const pendingTransactions = table();
  const organizations = table([{ urlKey: 'acme' }]);

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(db, {
      organizations,
      pendingTransactions,
      tables: [organizations, issues, pendingTransactions],
    });
  });

  it('drops the cached copy of that workspace, but not unsent changes', async () => {
    render(<ForgetWorkspace urlKey="acme" />);
    await waitFor(() => expect(issues.clear).toHaveBeenCalled());
    expect(pendingTransactions.clear).not.toHaveBeenCalled();
  });

  it('leaves the copy of another workspace', async () => {
    const read = vi.spyOn(organizations, 'toArray');
    render(<ForgetWorkspace urlKey="beta" />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(issues.clear).not.toHaveBeenCalled();
  });
});
