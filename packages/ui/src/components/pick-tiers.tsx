import type { PickTier } from '@pick-league/shared';
import { TierBadge } from '@pick-league/ui/components/tier-badge';
import { PICK_TIER_RANGE } from '@pick-league/ui/lib/pick-tiers';
import { cn } from '@pick-league/ui/lib/utils';

/** A pick tier's badge: the tier list's colours, tier 1 on the S gold. */
export function PickTierBadge({
  tier,
  size = 'sm',
  className,
}: {
  tier: PickTier;
  size?: 'sm' | 'md';
  className?: string;
}) {
  return (
    <TierBadge
      label={String(tier)}
      step={tier - 1}
      size={size}
      title={`Tier ${tier}: ${PICK_TIER_RANGE[tier]}`}
      className={className}
    />
  );
}

/** One line over a tier's picks: badge, "Tier 2", its range. Lower than a pick's row. */
export function PickTierHeader({ tier, className }: { tier: PickTier; className?: string }) {
  return (
    <div
      data-pick-tier={tier}
      className={cn(
        'flex h-6 min-w-0 items-center gap-2 text-[10px] leading-none whitespace-nowrap',
        className,
      )}
    >
      <PickTierBadge tier={tier} />
      <span className="font-semibold tracking-[0.18em] uppercase">Tier {tier}</span>
      <span className="truncate text-muted-foreground">{PICK_TIER_RANGE[tier]}</span>
    </div>
  );
}
