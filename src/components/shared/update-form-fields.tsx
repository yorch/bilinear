'use client';

import { Textarea } from '@/components/ui/textarea';
import { useTranslations } from '@/hooks/use-translations';
import {
  PROJECT_HEALTH_LABEL_KEYS,
  PROJECT_HEALTH_OPTIONS,
  PROJECT_HEALTH_SELECTED_CLASSES,
} from '@/lib/project-constants';
import { cn } from '@/lib/utils';

interface UpdateFormFieldsProps {
  body: string;
  health: string;
  onBodyChange: (value: string) => void;
  onHealthChange: (value: string) => void;
  placeholder?: string;
  showNone?: boolean;
}

export function UpdateFormFields({
  body,
  health,
  onBodyChange,
  onHealthChange,
  placeholder,
  showNone = false,
}: UpdateFormFieldsProps) {
  const t = useTranslations();
  return (
    <>
      <div className="mb-3 flex gap-1">
        <span className="mr-1 self-center text-xs text-muted-foreground">
          {t('properties.updateForm.health.label')}
        </span>
        {showNone && (
          <button
            aria-pressed={health === ''}
            className={cn(
              'rounded px-2 py-0.5 text-xs font-medium transition-colors',
              health === ''
                ? 'bg-foreground-faint text-foreground'
                : 'bg-muted text-muted-foreground hover:bg-accent',
            )}
            onClick={() => onHealthChange('')}
            type="button"
          >
            {t('properties.updateForm.health.none')}
          </button>
        )}
        {PROJECT_HEALTH_OPTIONS.map(h => (
          <button
            aria-pressed={health === h.value}
            className={cn(
              'rounded px-2 py-0.5 text-xs font-medium transition-colors',
              health === h.value
                ? PROJECT_HEALTH_SELECTED_CLASSES[h.value]
                : 'bg-muted text-muted-foreground hover:bg-accent',
            )}
            key={h.value}
            onClick={() => onHealthChange(h.value)}
            type="button"
          >
            {t(PROJECT_HEALTH_LABEL_KEYS[h.value] ?? h.label)}
          </button>
        ))}
      </div>
      <Textarea
        aria-label={t('properties.updateForm.bodyLabel')}
        className="resize-none"
        onChange={e => onBodyChange(e.target.value)}
        placeholder={placeholder ?? t('properties.updateForm.bodyPlaceholder')}
        rows={4}
        value={body}
      />
    </>
  );
}
