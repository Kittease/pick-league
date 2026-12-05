'use client';

import { Switch } from '@pick-league/ui/components/ui/switch';
import { Field, FieldLabel } from '@ui-sdk/react/field';
import { cn } from 'cn';
import type { ReactNode } from 'react';

/**
 * A switch and its visible label, side by side (ui-sdk Field): the label names the switch for
 * screen readers and agents, and pressing it toggles the switch.
 */
export function SwitchField({
  label,
  checked,
  onCheckedChange,
  title,
  size,
  className,
  labelClassName,
}: {
  label: ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Longer explanation on hover. */
  title?: string;
  size?: 'sm' | 'default';
  className?: string;
  labelClassName?: string;
}) {
  return (
    <Field className={cn('flex items-center gap-2', className)} title={title}>
      <Switch size={size} checked={checked} onCheckedChange={onCheckedChange} />
      <FieldLabel className={cn('text-sm select-none', labelClassName)}>{label}</FieldLabel>
    </Field>
  );
}
