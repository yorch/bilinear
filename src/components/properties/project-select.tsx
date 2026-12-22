'use client';

import { Target, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { PropertyPlaceholder } from '@/components/properties/property-placeholder';
import { SearchableSelectPopover } from '@/components/ui/searchable-select-popover';
import { useTranslations } from '@/hooks/use-translations';
import { cn, TOUCH_TARGET } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

interface ProjectSelectProps {
  /** Open the picker immediately (keyboard shortcut); clicking the trigger still works. */
  forceOpen?: boolean;
  /** Text shown beside the icon while no project is set. */
  label?: string;
  /** Show `label` only below `lg`, where the detail view hides its row labels. */
  labelBelowLg?: boolean;
  onChange: (projectId: string | null) => void;
  onClose?: () => void;
  value: string | null;
}

export const ProjectSelect = observer(function ProjectSelect({
  value,
  label,
  labelBelowLg,
  forceOpen,
  onChange,
  onClose,
}: ProjectSelectProps) {
  const t = useTranslations();
  const { projectStore } = useStore();
  const projects = projectStore.all;
  const current = value ? projectStore.findById(value) : null;

  return (
    <SearchableSelectPopover
      clearLabel={
        <>
          <X className="h-3 w-3" />
          {t('properties.project.removeFromProject')}
        </>
      }
      emptyText={t('properties.project.noProjectsFound')}
      forceOpen={forceOpen}
      getKey={project => project.id}
      isSelected={project => project.id === value}
      items={projects}
      matchesSearch={(project, search) => project.name.toLowerCase().includes(search.toLowerCase())}
      onClear={value ? () => onChange(null) : undefined}
      onClose={onClose}
      onSelect={project => onChange(project.id)}
      renderItem={project => (
        <>
          <span
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px]"
            style={{
              backgroundColor: `${project.color}20`,
              color: project.color,
            }}
          >
            {project.icon ?? ''}
          </span>
          <span className="truncate">{project.name}</span>
        </>
      )}
      searchPlaceholder={t('properties.project.searchPlaceholder')}
      triggerChildren={
        current ? (
          <>
            <Target className="h-3 w-3" />
            <span className="max-w-[100px] truncate">{current.name}</span>
          </>
        ) : (
          <PropertyPlaceholder icon={Target} label={label} labelBelowLg={labelBelowLg} />
        )
      }
      triggerClassName={cn(TOUCH_TARGET, 'max-md:justify-start')}
      triggerTitle={t('properties.project.setProject')}
    />
  );
});
