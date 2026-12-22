'use client';

import { Gauge } from 'lucide-react';
import { useState } from 'react';
import { PropertyPlaceholder } from '@/components/properties/property-placeholder';
import { Badge } from '@/components/ui/badge';
import { SelectPopover } from '@/components/ui/select-popover';
import { useTranslations } from '@/hooks/use-translations';
import { cn, TOUCH_TARGET } from '@/lib/utils';

/**
 * Estimation scale point values per estimation type.
 *
 * Exported because `BulkActionBar` offers the same scale for a multi-issue
 * edit. It briefly kept its own copy, which is the kind of duplication that
 * agrees on the day it is written and disagrees the first time a scale gains a
 * point.
 */
export const SCALE_OPTIONS: Record<string, Array<{ label: string; value: number }>> = {
  exponential: [
    { label: '1', value: 1 },
    { label: '2', value: 2 },
    { label: '4', value: 4 },
    { label: '8', value: 8 },
    { label: '16', value: 16 },
    { label: '32', value: 32 },
  ],
  fibonacci: [
    { label: '1', value: 1 },
    { label: '2', value: 2 },
    { label: '3', value: 3 },
    { label: '5', value: 5 },
    { label: '8', value: 8 },
    { label: '13', value: 13 },
  ],
  linear: [
    { label: '1', value: 1 },
    { label: '2', value: 2 },
    { label: '3', value: 3 },
    { label: '4', value: 4 },
    { label: '5', value: 5 },
  ],
  tShirt: [
    { label: 'XS', value: 1 },
    { label: 'S', value: 2 },
    { label: 'M', value: 3 },
    { label: 'L', value: 4 },
    { label: 'XL', value: 5 },
  ],
};

interface EstimatePickerProps {
  estimationType?: string;
  forceOpen?: boolean;
  /** Show a gauge icon before the value below `lg`, where the detail view hides property labels. */
  iconBelowLg?: boolean;
  /** Empty-state text beside the icon, for forms whose fields have no labels. */
  label?: string;
  /**
   * Short field name shown below `lg` — before a set value, and beside the icon
   * while empty — where the detail view hides the property labels.
   */
  labelBelowLg?: string;
  /** onChange receives null to clear the estimate */
  onChange: (estimate: number | null) => void;
  onClose?: () => void;
  value?: number | null;
}

/** Render a compact estimate badge/button showing the current value. */
function EstimateBadge({
  value,
  estimationType,
  label,
  labelBelowLg,
}: {
  value?: number | null;
  estimationType?: string;
  label?: string;
  labelBelowLg?: string;
}) {
  if (!value) {
    // An en-dash per row is the same noise as the word "Estimate" was: it
    // reports absence in a column the reader already scans for presence.
    return <PropertyPlaceholder icon={Gauge} label={label ?? labelBelowLg} labelBelowLg={!label} />;
  }

  if (estimationType === 'tShirt') {
    const opt = SCALE_OPTIONS.tShirt.find(o => o.value === value);
    return (
      <Badge className="bg-brand-subtle text-brand-subtle-foreground">{opt?.label ?? value}</Badge>
    );
  }

  return <Badge className="bg-brand-subtle text-brand-subtle-foreground">{value}</Badge>;
}

/**
 * Floating dropdown picker for issue estimates. Renders as a badge that opens
 * a popup of scale values. Falls back to a numeric input when no scale applies.
 */
export function EstimatePicker({
  value,
  estimationType = 'notUsed',
  forceOpen,
  iconBelowLg,
  label,
  labelBelowLg,
  onClose,
  onChange,
}: EstimatePickerProps) {
  const t = useTranslations();
  const scale = SCALE_OPTIONS[estimationType];

  return (
    <SelectPopover
      forceOpen={forceOpen}
      // Only a listbox in the branch that renders an option list. When the team
      // has no estimation scale the panel is a free-form number field, and
      // `role="listbox"` over a form field is exactly the mismatch the prop's
      // contract warns about.
      listbox={scale != null}
      onClose={onClose}
      panelClassName="min-w-[120px] py-1"
      triggerChildren={
        <>
          {labelBelowLg && value ? (
            <span className="text-xs text-muted-foreground lg:hidden">{labelBelowLg}</span>
          ) : null}
          {iconBelowLg && !labelBelowLg && value ? (
            <Gauge
              aria-hidden="true"
              className="h-3 w-3 shrink-0 text-muted-foreground lg:hidden"
            />
          ) : null}
          <EstimateBadge
            estimationType={estimationType}
            label={label}
            labelBelowLg={labelBelowLg}
            value={value}
          />
        </>
      }
      triggerClassName={cn('gap-1.5 px-1 py-0.5', TOUCH_TARGET, 'max-md:justify-start')}
      triggerTitle={t('properties.estimate.setEstimate')}
    >
      {close => (
        <>
          {/* Clear estimate */}
          {value != null && (
            <button
              aria-selected={false}
              className="w-full px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent"
              onClick={e => {
                e.stopPropagation();
                onChange(null);
                close();
              }}
              role="option"
              type="button"
            >
              {t('properties.estimate.noEstimate')}
            </button>
          )}

          {scale ? (
            scale.map(opt => (
              <button
                aria-selected={value === opt.value}
                className={cn(
                  'w-full px-3 py-1.5 text-left text-sm transition-colors',
                  value === opt.value
                    ? 'bg-brand-subtle font-medium text-brand-subtle-foreground'
                    : 'text-foreground-secondary hover:bg-accent',
                )}
                key={opt.value}
                // Matches the four sibling pickers: the picker is rendered
                // inside clickable rows, so a bubbling click would also
                // activate the row behind it.
                onClick={e => {
                  e.stopPropagation();
                  onChange(opt.value);
                  close();
                }}
                role="option"
                type="button"
              >
                {opt.label}
              </button>
            ))
          ) : (
            /* estimationType === 'notUsed' or unknown — free-form number */
            <NumericInput
              onSubmit={v => {
                onChange(v);
                close();
              }}
              value={value ?? undefined}
            />
          )}
        </>
      )}
    </SelectPopover>
  );
}

function NumericInput({
  value,
  onSubmit,
}: {
  value?: number;
  onSubmit: (v: number | null) => void;
}) {
  const t = useTranslations();
  const [draft, setDraft] = useState(value?.toString() ?? '');

  return (
    <div className="px-3 py-2 flex items-center gap-2">
      {/* `data-autofocus` rather than a self-focusing effect: the popover panel
          focuses on open too, and a child effect runs *before* its parent's, so
          the two fought and the panel won — landing focus on "Set" instead of
          this field. One mechanism, owned by the panel. */}
      <input
        className="w-20 rounded border border-border bg-transparent px-2 py-1 text-sm text-foreground outline-none focus:border-brand"
        data-autofocus
        min={0}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            const n = Number(draft);
            onSubmit(draft === '' ? null : Number.isFinite(n) ? n : null);
          }
          if (e.key === 'Escape') {
            onSubmit(value ?? null);
          }
        }}
        placeholder="0"
        step={1}
        type="number"
        value={draft}
      />
      <button
        className="rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
        onClick={() => {
          const n = Number(draft);
          onSubmit(draft === '' ? null : Number.isFinite(n) ? n : null);
        }}
        type="button"
      >
        {t('properties.estimate.set')}
      </button>
    </div>
  );
}
