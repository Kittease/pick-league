import { cn } from '@pick-league/ui/lib/utils';

/**
 * Tier colours, best first: the tier list's S / A / B / C / D, and the picks' tiers 1–4 (the
 * same steps, so a tier reads the same everywhere).
 */
export const TIER_TONES = [
  'bg-gold text-[#1b1406]',
  'bg-up text-[#06201a]',
  'bg-foreground/75 text-background',
  'bg-secondary text-foreground',
  'bg-down/25 text-down',
] as const;

const SIZE = {
  sm: 'size-4 text-[10px]',
  md: 'size-6 text-xs',
  lg: 'size-8 text-base',
} as const;

/** A square tier badge: `label` ("S", "1"…) on the colour of its step (`step` 0 = best). */
export function TierBadge({
  label,
  step,
  size = 'md',
  title,
  className,
}: {
  label: string;
  step: number;
  size?: keyof typeof SIZE;
  title?: string;
  className?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        'grid shrink-0 place-items-center font-semibold',
        SIZE[size],
        TIER_TONES[Math.min(Math.max(step, 0), TIER_TONES.length - 1)],
        className,
      )}
    >
      {label}
    </span>
  );
}
