import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { getServerTranslations } from '@/lib/i18n/server';

export default async function AdminNotFound() {
  const { t } = await getServerTranslations();
  return (
    <EmptyState
      action={
        <Link className={buttonVariants({ size: 'sm' })} href="/admin">
          {t('admin.nav.dashboard')}
        </Link>
      }
      title={t('errors.notFoundTitle')}
    />
  );
}
