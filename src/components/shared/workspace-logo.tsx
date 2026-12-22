import Image from 'next/image';
import { cn } from '@/lib/utils';

interface WorkspaceLogoProps {
  className?: string;
  logoUrl?: string | null;
  name: string;
  size?: number;
}

/** A workspace's uploaded logo, or its initial. Decorative: the name sits beside it. */
export function WorkspaceLogo({ className, logoUrl, name, size = 24 }: WorkspaceLogoProps) {
  if (logoUrl) {
    return (
      <Image
        alt=""
        className={cn('shrink-0 rounded-md object-cover', className)}
        height={size}
        src={logoUrl}
        style={{ height: size, width: size }}
        unoptimized
        width={size}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center justify-center rounded-md bg-brand-subtle text-xs font-semibold uppercase text-brand-subtle-foreground',
        className,
      )}
      style={{ height: size, width: size }}
    >
      {name.trim().charAt(0)}
    </span>
  );
}
