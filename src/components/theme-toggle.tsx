'use client';

import { Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTheme } from '@/hooks/use-theme';
import { useTranslations } from '@/hooks/use-translations';
import { cn, TOUCH_TARGET_SQUARE } from '@/lib/utils';

const OPTIONS = [
  { icon: Sun, key: 'theme.light', value: 'light' as const },
  { icon: Moon, key: 'theme.dark', value: 'dark' as const },
  { icon: Monitor, key: 'theme.system', value: 'system' as const },
];

const CYCLE: Record<string, 'light' | 'dark' | 'system'> = {
  dark: 'system',
  light: 'dark',
  system: 'light',
};

interface ThemeToggleProps {
  className?: string;
  /** Render a single icon button that cycles through themes. For compact spaces (e.g. collapsed sidebar). */
  compact?: boolean;
}

/**
 * Three-way toggle: Light / Dark / System.
 * Pass `compact` to render a single cycling icon button instead.
 */
export function ThemeToggle({ className, compact = false }: ThemeToggleProps) {
  const { setTheme, theme } = useTheme();
  const t = useTranslations();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  if (compact) {
    const current = mounted ? (OPTIONS.find(o => o.value === theme) ?? OPTIONS[2]) : OPTIONS[2];
    const Icon = current.icon;
    const label = t(current.key);
    return (
      <button
        aria-label={t('theme.currentTheme', { theme: label })}
        className={cn(
          'flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
          TOUCH_TARGET_SQUARE,
          className,
        )}
        onClick={() => setTheme(CYCLE[theme])}
        title={t('theme.currentTheme', { theme: label })}
        type="button"
      >
        <Icon className="h-4 w-4" />
      </button>
    );
  }

  return (
    <fieldset
      className={cn(
        'relative flex items-center gap-0.5 rounded-md bg-muted p-0.5 border-0 m-0',
        className,
      )}
    >
      <legend className="sr-only">{t('theme.colorTheme')}</legend>
      {OPTIONS.map(({ icon: Icon, key, value }) => (
        <button
          aria-pressed={mounted ? theme === value : undefined}
          className={cn(
            'flex h-6 w-6 items-center justify-center rounded transition-colors',
            TOUCH_TARGET_SQUARE,
            mounted && theme === value
              ? 'bg-surface-raised text-foreground shadow-e1'
              : 'text-muted-foreground hover:text-foreground',
          )}
          key={value}
          onClick={() => setTheme(value)}
          title={t(key)}
          type="button"
        >
          <Icon className="h-3.5 w-3.5" />
        </button>
      ))}
    </fieldset>
  );
}
