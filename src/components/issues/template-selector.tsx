'use client';

import { FileText, Star, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { SelectPopover } from '@/components/ui/select-popover';
import { useTranslations } from '@/hooks/use-translations';
import { cn, TOUCH_TARGET } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

// ─── Types ────────────────────────────────────────────────────────────────────

interface TemplateSelectorProps {
  forceOpen?: boolean;
  onClose?: () => void;
  onSelect: (templateData: object) => void;
  teamId: string;
}

// ─── Component ────────────────────────────────────────────────────────────────

export const TemplateSelector = observer(function TemplateSelector({
  teamId,
  onSelect,
  forceOpen,
  onClose,
}: TemplateSelectorProps) {
  const t = useTranslations();
  const { issueTemplateStore } = useStore();
  // Default first, then alphabetical.
  const templates = issueTemplateStore.findByTeamId(teamId);

  if (templates.length === 0) {
    return null;
  }

  return (
    <SelectPopover
      forceOpen={forceOpen}
      onClose={onClose}
      panelClassName="w-72 py-1"
      triggerChildren={
        <>
          <FileText className="h-3.5 w-3.5" />
          {t('issueDetail.templates.applyTemplate')}
        </>
      }
      triggerClassName="gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted"
    >
      {close => (
        <>
          {/* Header */}
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <span className="text-xs font-semibold text-muted-foreground">
              {t('issueDetail.templates.title')}
            </span>
            <button
              aria-label={t('common.close')}
              className={cn(
                'rounded p-0.5 text-muted-foreground hover:text-foreground-secondary',
                TOUCH_TARGET,
              )}
              onClick={close}
              type="button"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <ul className="max-h-64 overflow-y-auto py-1">
            {templates.map(template => (
              <li key={template.id}>
                <button
                  className="w-full px-3 py-2 text-left hover:bg-accent"
                  onClick={() => {
                    onSelect(template.templateData);
                    close();
                  }}
                  type="button"
                >
                  <div className="flex items-center gap-2">
                    <span className="flex-1 truncate text-sm font-medium text-foreground">
                      {template.name}
                    </span>
                    {template.isDefault && (
                      <Star className="h-3.5 w-3.5 shrink-0 fill-warning text-warning-subtle-foreground" />
                    )}
                  </div>
                  {template.description && (
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {template.description}
                    </p>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </SelectPopover>
  );
});
