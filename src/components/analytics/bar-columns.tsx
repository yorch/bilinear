import { cn } from '@/lib/utils';

export interface BarColumn {
  /** Accessible name for the whole column; set it when the visible text is not enough. */
  ariaLabel?: string;
  color?: string;
  key: string;
  label: string;
  value: number;
  /** Text above the bar; defaults to the value. Zero shows nothing. */
  valueText?: string;
}

interface BarColumnsProps {
  className?: string;
  columnClassName?: string;
  columns: BarColumn[];
}

/**
 * The one vertical bar chart.
 *
 * The layout is load-bearing: a bar's height is a percentage, which only
 * resolves against a parent of definite height. So the row stretches its
 * columns and each bar sits in a `flex-1` track. With `items-end` on the row
 * the columns are auto-height and every bar collapses to nothing.
 */
export function BarColumns({ className, columnClassName, columns }: BarColumnsProps) {
  const max = Math.max(...columns.map(c => c.value), 1);
  return (
    <div className={cn('flex h-32 items-stretch gap-2', className)}>
      {columns.map(column => (
        <div
          className={cn('flex min-w-0 flex-1 flex-col items-center gap-1', columnClassName)}
          key={column.key}
          {...(column.ariaLabel ? { 'aria-label': column.ariaLabel, role: 'img' } : {})}
        >
          <span className="text-[10px] font-medium tabular-nums text-muted-foreground">
            {column.value > 0 ? (column.valueText ?? column.value) : ''}
          </span>
          {/* The track makes an empty column read as zero, not as a missing bar. */}
          <div
            className="flex w-full flex-1 flex-col justify-end rounded-t bg-muted/60"
            data-testid="bar-track"
          >
            <div
              className="w-full rounded-t transition-[height]"
              style={{
                backgroundColor: column.color ?? 'var(--chart-primary)',
                height: `${(column.value / max) * 100}%`,
              }}
            />
          </div>
          <span
            className="max-w-full truncate text-[10px] text-muted-foreground"
            title={column.label}
          >
            {column.label}
          </span>
        </div>
      ))}
    </div>
  );
}
