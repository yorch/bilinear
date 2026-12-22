'use client';

import type { NodeViewProps } from '@tiptap/react';
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import { useTranslations } from '@/hooks/use-translations';
import { cn } from '@/lib/utils';
import { UnsupportedSchema } from './unsupported-schema';

function UnsupportedView({ selected }: NodeViewProps) {
  const t = useTranslations();
  return (
    <NodeViewWrapper>
      <div
        className={cn(
          'my-2 rounded-md border border-dashed border-border bg-card p-3 text-xs text-muted-foreground',
          selected && 'border-brand',
        )}
      >
        {t('editor.unsupported')}
      </div>
    </NodeViewWrapper>
  );
}

export const UnsupportedNode = UnsupportedSchema.extend({
  addNodeView() {
    return ReactNodeViewRenderer(UnsupportedView);
  },
});
