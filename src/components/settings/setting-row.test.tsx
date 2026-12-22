import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { translate } from '@/lib/i18n';
import type { ResolvedSettingDto } from '@/lib/settings-api';
import { SettingRow } from './setting-row';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string, params?: Record<string, string | number>) =>
    translate('en', key, params),
}));

const base: ResolvedSettingDto = {
  editableBy: 'platform-admin',
  enumValues: null,
  envIsSet: false,
  envVarName: null,
  key: 'invite.expiryDays',
  labelKey: 'config.invite.expiryDays',
  locked: false,
  max: 30,
  min: 1,
  redacted: false,
  restartRequired: false,
  scopes: ['platform', 'org'],
  source: 'code-default',
  type: 'int',
  value: 7,
  writable: true,
};
const onChange = vi.fn();

function show(over: Partial<ResolvedSettingDto> = {}) {
  render(<SettingRow onChange={onChange} scope="org" setting={{ ...base, ...over }} writable />);
  return screen.getByLabelText(
    over.type === 'string' ? 'Product name' : 'Invite expiry (days)',
  ) as HTMLInputElement;
}

async function typeAndEnter(input: HTMLInputElement, value: string) {
  await act(async () => {
    input.focus();
    fireEvent.change(input, { target: { value } });
  });
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' });
  });
}

beforeEach(() => {
  onChange.mockReset().mockResolvedValue(undefined);
});

it('says where the value comes from and what is allowed, in words', () => {
  show();
  expect(screen.getByText(/Using the built-in default · 1 to 30/)).toBeTruthy();
});

it('submits once when Enter also takes focus away', async () => {
  const input = show();
  await typeAndEnter(input, '9');
  // Saving disables the field, and a browser then blurs it if it still has focus.
  if (document.activeElement === input) {
    await act(async () => {
      fireEvent.blur(input);
    });
  }
  expect(onChange.mock.calls).toEqual([[9]]);
});

it.each([
  ['1.5', 'Enter a whole number.'],
  ['99', 'Must be between 1 and 30.'],
])('explains %s next to the field without sending it', async (typed, message) => {
  const input = show();
  await typeAndEnter(input, typed);
  expect(screen.getByRole('alert').textContent).toBe(message);
  expect(onChange).not.toHaveBeenCalled();
});

it('refuses a blank name', async () => {
  const input = show({
    key: 'branding.appName',
    labelKey: 'config.branding.appName',
    max: 60,
    type: 'string',
    value: 'Bilinear',
  });
  await typeAndEnter(input, '   ');
  expect(screen.getByRole('alert').textContent).toBe('This cannot be blank.');
  expect(onChange).not.toHaveBeenCalled();
});
