'use client';

import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { useTranslations } from '@/hooks/use-translations';
import { cn } from '@/lib/utils';
import { type SlashCommandItem, slashItemDescription, slashItemTitle } from './slash-commands';
import { useEditorActiveOption } from './suggestion-popup';

interface SlashCommandListProps {
  command: (item: SlashCommandItem) => void;
  /** The editor that keeps focus while the list is open. */
  editorDom?: Element;
  items: SlashCommandItem[];
}

export interface SlashCommandListHandle {
  onKeyDown: (event: KeyboardEvent) => boolean;
}

export const SlashCommandList = forwardRef<SlashCommandListHandle, SlashCommandListProps>(
  function SlashCommandList({ items, command, editorDom }, ref) {
    const t = useTranslations();
    const [selectedIndex, setSelectedIndex] = useState(0);
    const listRef = useRef<HTMLDivElement>(null);
    const listboxId = useId();
    const active = items[selectedIndex];
    useEditorActiveOption(editorDom, listboxId, active && `${listboxId}-${active.id}`);

    // biome-ignore lint/correctness/useExhaustiveDependencies: items triggers reset
    useEffect(() => {
      setSelectedIndex(0);
    }, [items]);

    useEffect(() => {
      const el = listRef.current?.children[selectedIndex] as HTMLElement | undefined;
      el?.scrollIntoView({ block: 'nearest' });
    }, [selectedIndex]);

    useImperativeHandle(
      ref,
      () => ({
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === 'ArrowUp') {
            setSelectedIndex(i => (i <= 0 ? items.length - 1 : i - 1));
            return true;
          }
          if (event.key === 'ArrowDown') {
            setSelectedIndex(i => (i >= items.length - 1 ? 0 : i + 1));
            return true;
          }
          if (event.key === 'Enter') {
            const item = items[selectedIndex];
            if (item) {
              command(item);
            }
            return true;
          }
          return false;
        },
      }),
      [items, command, selectedIndex],
    );

    if (items.length === 0) {
      return (
        <div className="slash-popup rounded-md border border-border bg-card p-2 text-xs text-muted-foreground shadow-e2">
          {t('editor.noResults')}
        </div>
      );
    }

    return (
      <div
        aria-label={t('editor.slashMenu.label')}
        className="slash-popup max-h-72 w-64 overflow-y-auto rounded-md border border-border bg-card py-1 shadow-e2"
        id={listboxId}
        ref={listRef}
        role="listbox"
      >
        {items.map((item, index) => (
          <div key={item.id} role="presentation">
            <button
              aria-selected={index === selectedIndex}
              className={cn(
                'flex w-full items-center gap-3 px-3 py-1.5 text-left transition-colors',
                index === selectedIndex
                  ? 'bg-brand-subtle text-brand-subtle-foreground'
                  : 'text-foreground-secondary hover:bg-accent',
              )}
              id={`${listboxId}-${item.id}`}
              onMouseDown={e => {
                e.preventDefault();
                command(item);
              }}
              role="option"
              type="button"
            >
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-border bg-card font-mono text-xs text-muted-foreground">
                {item.icon}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">
                  {slashItemTitle(item, t)}
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {slashItemDescription(item, t)}
                </span>
              </span>
            </button>
          </div>
        ))}
      </div>
    );
  },
);
