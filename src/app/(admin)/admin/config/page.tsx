'use client';

import { useState } from 'react';
import { SettingRow } from '@/components/settings/setting-row';
import { useSettingsEditor } from '@/components/settings/use-settings-editor';
import { InlineRetry } from '@/components/shared/inline-retry';
import { SectionHeader } from '@/components/shared/section-header';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { RowsSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useTranslations } from '@/hooks/use-translations';
import { groupByArea } from '@/lib/settings-api';
import { getErrorMessage } from '@/lib/utils';

/**
 * Platform-wide configuration console.
 *
 * Every row is rendered from the registry rather than hand-written, so adding a
 * knob is one `defineSetting` entry and nothing here changes. The page shows
 * the *effective* value and where it came from, which is what makes "why is it
 * behaving like that here" answerable without reading source.
 *
 * Platform scope only. A tenant's plan limits are edited on its detail page,
 * and workspace-level knobs on the workspace settings page — same
 * component, different scope.
 */
export default function AdminConfigPage() {
  const t = useTranslations();
  useDocumentTitle(t('admin.nav.config'));
  const [query, setQuery] = useState('');
  // ~28 read-only environment rows dwarf the ~30 editable ones, so they start collapsed.
  const [envOpen, setEnvOpen] = useState(false);

  const { cause, change, error, loading, refetch, settings } = useSettingsEditor('platform');

  if (loading) {
    return <RowsSkeleton count={8} />;
  }

  if (error) {
    // The admin console is the surface where the server's own text is the
    // diagnostic — see .claude/rules/frontend.md on useRetryableFetch.
    return (
      <InlineRetry message={getErrorMessage(cause, t('config.loadError'))} onRetry={refetch} />
    );
  }

  const needle = query.trim().toLowerCase();
  const visible = needle
    ? settings.filter(
        item =>
          item.key.toLowerCase().includes(needle) ||
          t(item.labelKey).toLowerCase().includes(needle),
      )
    : settings;
  const groups = groupByArea(visible);

  return (
    <div className="space-y-8">
      <div>
        <h1 className="font-semibold text-foreground text-lg">{t('config.title')}</h1>
        <p className="mt-1 text-muted-foreground text-sm">{t('config.description')}</p>
      </div>

      <Input
        aria-label={t('config.filterPlaceholder')}
        className="sm:max-w-sm"
        onChange={e => setQuery(e.target.value)}
        placeholder={t('config.filterPlaceholder')}
        type="search"
        value={query}
      />

      {groups.length === 0 && <EmptyState size="compact" title={t('config.noMatches')} />}

      {groups.map(({ area, items }) => {
        // A filter match inside the environment group opens it: hiding a hit
        // behind a collapsed header would read as "no result".
        const collapsible = area === 'env';
        const open = !collapsible || envOpen || needle !== '';
        return (
          <section key={area}>
            <div className="mb-1">
              <SectionHeader
                as="h2"
                collapsed={collapsible ? !open : undefined}
                count={collapsible ? items.length : undefined}
                onToggle={collapsible ? () => setEnvOpen(v => !v) : undefined}
                title={t(`config.areas.${area}`)}
              />
            </div>
            {open && (
              <div className="rounded-lg border border-border bg-card px-4">
                {items.map(setting => (
                  <SettingRow
                    key={setting.key}
                    onChange={value => change(setting, value)}
                    scope="platform"
                    setting={setting}
                    writable={setting.writable}
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
