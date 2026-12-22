'use client';

import { FileText, Loader2, Paperclip, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { InlineRetry } from '@/components/shared/inline-retry';
import { SectionAddButton, SectionHeader } from '@/components/shared/section-header';
import { useFormatters } from '@/hooks/use-formatters';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import { gqlMutate, gqlQuery } from '@/lib/graphql';
import { toast } from '@/lib/toast';
import { uploadErrorMessage } from '@/lib/upload-error';
import { cn, getErrorMessage, TOUCH_TARGET } from '@/lib/utils';

interface Attachment {
  id: string;
  mimeType: string;
  name: string;
  size: number;
  url: string;
}

interface FileAttachmentsProps {
  issueId: string;
  readOnly?: boolean;
}

async function fetchIssueFiles(issueId: string): Promise<Attachment[]> {
  // Throws on a GraphQL error so the `InlineRetry` branch is reachable —
  // returning [] rendered a failed load as "no attachments".
  return gqlQuery<Attachment[]>(
    `query IssueFiles($issueId: ID!) {
        issueFiles(issueId: $issueId) { id name size url mimeType }
      }`,
    { issueId },
    'issueFiles',
  );
}

async function deleteFile(fileId: string): Promise<void> {
  await gqlMutate(
    `mutation FileDelete($id: ID!) {
        fileDelete(id: $id) { success }
      }`,
    { id: fileId },
  );
}

export function FileAttachments({ issueId, readOnly = false }: FileAttachmentsProps) {
  const t = useTranslations();
  const { formatFileSize } = useFormatters();
  const [uploading, setUploading] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Attachment | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const {
    data: attachments,
    setData: setAttachments,
    error: loadError,
    refetch: loadAttachments,
  } = useRetryableFetch<Attachment[]>(() => fetchIssueFiles(issueId), [issueId], []);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (!files.length) {
      return;
    }
    if (inputRef.current) {
      inputRef.current.value = '';
    }

    setUploading(true);
    try {
      for (const file of files) {
        const form = new FormData();
        form.append('file', file);
        form.append('issueId', issueId);
        try {
          const res = await fetch('/api/upload', { body: form, method: 'POST' });
          if (!res.ok) {
            const err = (await res.json().catch(() => null)) as {
              code?: string;
              error?: string;
            } | null;
            toast.error(uploadErrorMessage(t, err, t('issueDetail.attachments.uploadFailed')));
            continue;
          }
          const uploaded = (await res.json()) as Attachment;
          // Per file, so a later failure doesn't hide what already uploaded.
          setAttachments(prev => [...prev, uploaded]);
        } catch {
          toast.error(t('issueDetail.attachments.uploadFailed'));
        }
      }
    } finally {
      setUploading(false);
    }
  };

  const handleDelete = async (att: Attachment) => {
    try {
      await deleteFile(att.id);
      setAttachments(prev => prev.filter(a => a.id !== att.id));
    } catch (err) {
      toast.error(getErrorMessage(err, t('issueDetail.attachments.failedToDelete')));
    }
  };

  return (
    <div>
      <div className="mb-2">
        <SectionHeader
          action={
            !readOnly && (
              <SectionAddButton
                disabled={uploading}
                icon={
                  uploading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Paperclip className="h-3.5 w-3.5" />
                  )
                }
                label={
                  uploading
                    ? t('issueDetail.attachments.uploading')
                    : t('issueDetail.attachments.attach')
                }
                onClick={() => inputRef.current?.click()}
              />
            )
          }
          count={attachments.length}
          title={t('issueDetail.attachments.title')}
        />
      </div>
      <input
        aria-label={t('issueDetail.attachments.attachFile')}
        className="hidden"
        multiple
        onChange={handleFileSelect}
        ref={inputRef}
        type="file"
      />
      {attachments.length > 0 ? (
        <ul className="space-y-1">
          {attachments.map(att => (
            <li
              className="flex items-center gap-2 rounded-md border border-border p-2 text-xs"
              key={att.id}
            >
              <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <a
                className="flex-1 truncate text-foreground-secondary hover:text-brand"
                href={att.url}
                rel="noopener noreferrer"
                target="_blank"
              >
                {att.name}
              </a>
              <span className="shrink-0 text-muted-foreground">{formatFileSize(att.size)}</span>
              {!readOnly && (
                <button
                  aria-label={t('issueDetail.attachments.removeAttachment')}
                  className={cn(
                    'text-muted-foreground hover:text-danger-subtle-foreground',
                    TOUCH_TARGET,
                  )}
                  onClick={() => setPendingDelete(att)}
                  type="button"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : loadError ? (
        <InlineRetry
          className="py-2"
          message={t('issueDetail.attachments.failedToLoad')}
          onRetry={loadAttachments}
        />
      ) : (
        <p className="text-xs italic text-muted-foreground">{t('issueDetail.attachments.empty')}</p>
      )}
      <ConfirmDialog
        confirmLabel={t('issueDetail.attachments.removeAttachment')}
        message={t('issueDetail.attachments.removeConfirmBody', {
          name: pendingDelete?.name ?? '',
        })}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const att = pendingDelete;
          setPendingDelete(null);
          if (att) {
            void handleDelete(att);
          }
        }}
        open={pendingDelete !== null}
        title={t('issueDetail.attachments.removeConfirmTitle')}
      />
    </div>
  );
}
