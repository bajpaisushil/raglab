'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';

/**
 * Deliberately not the Radix progress primitive: RAGLab renders many tiny
 * inline score bars, and a plain div avoids a portal/context per bar.
 */
export function Meter({
  value,
  max = 1,
  className,
  barClassName,
}: {
  value: number;
  max?: number;
  className?: string;
  barClassName?: string;
}) {
  const pctValue = max === 0 ? 0 : Math.max(0, Math.min(1, value / max)) * 100;
  return (
    <div
      className={cn('h-1.5 w-full overflow-hidden rounded-full bg-surface-2', className)}
      role="meter"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={max}
    >
      <div
        className={cn('h-full rounded-full bg-primary transition-[width] duration-300', barClassName)}
        style={{ width: `${pctValue}%` }}
      />
    </div>
  );
}
