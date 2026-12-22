'use client';

import { useEffect, useId, useState } from 'react';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { Input } from '@/components/ui/input';
import { useTranslations } from '@/hooks/use-translations';

/** Confirms suspending a workspace, says what that does, and takes an optional reason. */
export function SuspendTenantDialog({
  name,
  onCancel,
  onConfirm,
  open,
}: {
  name: string;
  onCancel: () => void;
  onConfirm: (reason: string | null) => void;
  open: boolean;
}) {
  const t = useTranslations();
  const fieldId = useId();
  const [reason, setReason] = useState('');

  useEffect(() => {
    if (open) {
      setReason('');
    }
  }, [open]);

  return (
    <ConfirmDialog
      confirmLabel={t('admin.tenants.suspend')}
      message={t('admin.tenants.suspendConfirm', { name })}
      onCancel={onCancel}
      onConfirm={() => onConfirm(reason.trim() || null)}
      open={open}
      title={t('admin.tenants.suspendTitle')}
    >
      <div className="mt-3">
        <label className="mb-1 block text-xs text-muted-foreground" htmlFor={fieldId}>
          {t('admin.tenants.suspendReason')}
        </label>
        <Input
          id={fieldId}
          maxLength={500}
          onChange={e => setReason(e.target.value)}
          value={reason}
        />
      </div>
    </ConfirmDialog>
  );
}
