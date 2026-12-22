'use client';

import { RefreshCw, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { PropertyPlaceholder } from '@/components/properties/property-placeholder';
import { Badge } from '@/components/ui/badge';
import { SearchableSelectPopover } from '@/components/ui/searchable-select-popover';
import { useFormatters } from '@/hooks/use-formatters';
import { useTranslations } from '@/hooks/use-translations';
import {
  cyclesForPicker,
  formatCycleRange,
  getCycleDisplayName,
  isActiveCycle,
} from '@/lib/cycle-utils';
import { cn, TOUCH_TARGET } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

interface CycleSelectProps {
  /** Open the picker immediately (keyboard shortcut); clicking the trigger still works. */
  forceOpen?: boolean;
  /** Text shown beside the icon while no cycle is set. */
  label?: string;
  /** Show `label` only below `lg`, where the detail view hides its row labels. */
  labelBelowLg?: boolean;
  onChange: (cycleId: string | null) => void;
  onClose?: () => void;
  teamId: string;
  value: string | null;
}

export const CycleSelect = observer(function CycleSelect({
  value,
  teamId,
  label,
  labelBelowLg,
  forceOpen,
  onChange,
  onClose,
}: CycleSelectProps) {
  const t = useTranslations();
  const { formatDate } = useFormatters();
  const { cycleStore } = useStore();
  const cycles = cyclesForPicker(cycleStore.findByTeamId(teamId));
  const current = value ? cycleStore.findById(value) : null;

  return (
    <SearchableSelectPopover
      clearLabel={
        <>
          <X className="h-3 w-3" />
          {t('properties.cycle.removeFromCycle')}
        </>
      }
      emptyText={t('properties.cycle.noCyclesFound')}
      forceOpen={forceOpen}
      getKey={cycle => cycle.id}
      isSelected={cycle => cycle.id === value}
      items={cycles}
      matchesSearch={(cycle, search) =>
        getCycleDisplayName(cycle, t).toLowerCase().includes(search.toLowerCase())
      }
      onClear={value ? () => onChange(null) : undefined}
      onClose={onClose}
      onSelect={cycle => onChange(cycle.id)}
      panelClassName="w-72"
      renderItem={cycle => (
        <>
          <RefreshCw className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-left">{getCycleDisplayName(cycle, t)}</span>
          {isActiveCycle(cycle) && (
            <Badge className="shrink-0 bg-success-subtle px-1.5 text-[10px] text-success-subtle-foreground">
              {t('properties.cycle.active')}
            </Badge>
          )}
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
            {formatCycleRange(cycle, formatDate)}
          </span>
        </>
      )}
      searchPlaceholder={t('properties.cycle.searchPlaceholder')}
      triggerChildren={
        current ? (
          <>
            <RefreshCw className="h-3 w-3" />
            <span className="max-w-[100px] truncate">{getCycleDisplayName(current, t)}</span>
          </>
        ) : (
          <PropertyPlaceholder icon={RefreshCw} label={label} labelBelowLg={labelBelowLg} />
        )
      }
      triggerClassName={cn(TOUCH_TARGET, 'max-md:justify-start')}
      triggerTitle={t('properties.cycle.setCycle')}
    />
  );
});
