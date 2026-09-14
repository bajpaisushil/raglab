import * as React from 'react';
import { cn } from '@/lib/utils';

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-3 px-6 py-12 text-center', className)}>
      {icon && <div className="text-muted-foreground/60">{icon}</div>}
      <div className="space-y-1">
        <div className="text-sm font-medium">{title}</div>
        {description && <div className="mx-auto max-w-md text-xs leading-relaxed text-muted-foreground">{description}</div>}
      </div>
      {action}
    </div>
  );
}
