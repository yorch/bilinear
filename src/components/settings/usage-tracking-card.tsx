'use client';

import { useSettingsEditor } from '@/components/settings/use-settings-editor';
import { LoadError } from '@/components/shared/load-error';
import { SectionHeader } from '@/components/shared/section-header';
import { SettingToggleRow } from '@/components/shared/setting-toggle-row';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import { gqlQuery } from '@/lib/graphql';

const USAGE_TRACKING_CONFIGURED_QUERY = `
  query UsageTrackingConfigured { usageTrackingConfigured }
`;

/**
 * A workspace admin's opt-out from usage tracking. Not shown on a server that
 * tracks nothing: there would be nothing to opt out of.
 */
export function UsageTrackingCard() {
  const { data: configured } = useRetryableFetch<boolean>(
    () => gqlQuery<boolean>(USAGE_TRACKING_CONFIGURED_QUERY, {}, 'usageTrackingConfigured'),
    [],
    false,
  );
  return configured ? <UsageTrackingToggle /> : null;
}

function UsageTrackingToggle() {
  const t = useTranslations();
  const { cause, change, error, refetch, settings } = useSettingsEditor('org');
  const setting = settings.find(s => s.key === 'tracking.workspaceEnabled');

  // A failed read is not "no such setting": say so and offer a retry.
  if (error) {
    return (
      <section>
        <div className="mb-4">
          <SectionHeader as="h2" title={t('settings.workspace.usageTracking')} />
        </div>
        <LoadError cause={cause} fallback={t('config.loadError')} onRetry={() => void refetch()} />
      </section>
    );
  }

  // Absent for anyone who may not read it.
  if (!setting) {
    return null;
  }

  return (
    <section>
      <div className="mb-4">
        <SectionHeader as="h2" title={t('settings.workspace.usageTracking')} />
      </div>
      <div className="rounded-lg border border-border bg-card px-5 py-4">
        <SettingToggleRow
          checked={setting.value === true}
          description={t('settings.workspace.usageTrackingDescription')}
          disabled={!setting.writable}
          label={t('settings.workspace.usageTrackingAllow')}
          // `change` has already toasted the failure (and rethrows only for
          // draft-holding rows); the switch never moved.
          onCheckedChange={checked => void change(setting, checked).catch(() => {})}
        />
      </div>
    </section>
  );
}
