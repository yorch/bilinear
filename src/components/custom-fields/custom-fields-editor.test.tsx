import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DBCustomFieldDefinition } from '@/lib/db';
import { CustomFieldStore } from '@/stores/custom-field-store';
import { CustomFieldsEditor } from './custom-fields-editor';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-formatters', () => ({ useFormatters: () => ({ intlLocale: 'en-US' }) }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));
const gqlMutate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/graphql', () => ({ gqlMutate }));

let customFieldStore: CustomFieldStore;
vi.mock('@/providers/store-provider', () => ({ useStore: () => ({ customFieldStore }) }));

const def = (over: Partial<DBCustomFieldDefinition>) =>
  ({
    createdAt: '',
    organizationId: 'o',
    required: false,
    sortOrder: 0,
    teamId: null,
    updatedAt: '',
    ...over,
  }) as DBCustomFieldDefinition;

const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed');

/** Settles each mutation by hand, in the order they were sent. */
let settle: Array<{ fail: () => void; ok: () => void }>;

beforeEach(() => {
  toastError.mockReset();
  settle = [];
  gqlMutate.mockReset().mockImplementation(
    (_doc: string, { issueId, values }: { issueId: string; values: object[] }) =>
      new Promise((resolve, reject) => {
        settle.push({
          fail: () => reject(new Error('nope')),
          ok: () =>
            resolve({
              customFieldValuesSet: { values: values.map(v => ({ ...v, id: 'v', issueId })) },
            }),
        });
      }),
  );
  customFieldStore = new CustomFieldStore();
  customFieldStore.upsertDefinitions([
    def({ id: 'c', name: 'Check', type: 'checkbox' }),
    def({
      id: 'm',
      name: 'Multi',
      options: [
        { label: 'A', value: 'a' },
        { label: 'B', value: 'b' },
      ] as never,
      type: 'multi_select',
    }),
  ]);
});

describe('CustomFieldsEditor', () => {
  it('shows a change at once and keeps it after the server confirms', async () => {
    render(<CustomFieldsEditor issueId="i1" teamId="t1" />);
    const box = screen.getByRole('checkbox');
    fireEvent.click(box);
    expect(box).toBeChecked();
    await act(async () => {});
    await act(async () => settle[0].ok());
    expect(box).toBeChecked();
    expect(customFieldStore.findValue('i1', 'c')?.value).toBe(true);
  });

  it('builds a second quick pick on the first and sends the writes in order', async () => {
    render(<CustomFieldsEditor issueId="i1" teamId="t1" />);
    fireEvent.click(screen.getByRole('button', { name: 'A' }));
    fireEvent.click(screen.getByRole('button', { name: 'B' }));
    expect([pressed('A'), pressed('B')]).toEqual(['true', 'true']);
    await act(async () => {});
    expect(gqlMutate).toHaveBeenCalledTimes(1);
    await act(async () => settle[0].ok());
    // The first answer knows only A; the pending pick still wins on screen.
    expect(pressed('B')).toBe('true');
    expect(gqlMutate.mock.calls[1][1].values).toEqual([{ definitionId: 'm', value: ['a', 'b'] }]);
    await act(async () => settle[1].ok());
    expect([pressed('A'), pressed('B')]).toEqual(['true', 'true']);
  });

  it('rolls back and reports a rejected change', async () => {
    render(<CustomFieldsEditor issueId="i1" teamId="t1" />);
    fireEvent.click(screen.getByRole('checkbox'));
    await act(async () => {});
    await act(async () => settle[0].fail());
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(toastError).toHaveBeenCalled();
  });
});
