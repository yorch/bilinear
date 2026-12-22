'use client';

import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import type { SettingScope } from '@/lib/config';
import {
  clearSetting,
  fetchSettings,
  type ResolvedSettingDto,
  setSetting,
} from '@/lib/settings-api';
import { toast } from '@/lib/toast';
import { getErrorMessage } from '@/lib/utils';

/**
 * Load and edit the knobs stored at one scope, for a list of `SettingRow`s.
 * `change` writes exactly one knob (`null` resets it to inherited).
 */
export function useSettingsEditor(scope: SettingScope, scopeId: string | null = null) {
  const t = useTranslations();
  const {
    cause,
    data: settings,
    error,
    loading,
    refetch,
    setData,
  } = useRetryableFetch<ResolvedSettingDto[]>(
    () => fetchSettings(scope, scopeId),
    [scope, scopeId],
    [],
  );

  async function change(setting: ResolvedSettingDto, value: boolean | number | string | null) {
    try {
      const updated =
        value === null
          ? await clearSetting(setting.key, scope, scopeId)
          : await setSetting(setting.key, scope, value, scopeId);
      // The server returns the *re-resolved* setting, so a reset reports the
      // layer that now supplies the value rather than guessing it.
      setData(prev => prev.map(s => (s.key === updated.key ? updated : s)));
      toast.success(value === null ? t('config.resetToast') : t('config.savedToast'));
    } catch (err) {
      toast.error(getErrorMessage(err, t('config.saveError')));
      // Rethrown so SettingRow reverts its draft; swallowed, the rejected value
      // would stay in the field and be submitted again on every blur.
      throw err;
    }
  }

  return { cause, change, error, loading, refetch, settings };
}
