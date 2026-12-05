'use client';

import type {
  DraftEvaluationResponse,
  Reason,
  TeamDamage,
  TeamGameLength,
  TeamPower,
} from '@pick-league/shared';
import { ReasonList } from '@pick-league/ui/components/reasons';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@pick-league/ui/components/ui/popover';
import { compact, patchesText } from '@pick-league/ui/lib/format';
import {
  damageLabel,
  damageShares,
  gameLengthTakeaway,
  gameLengthTitle,
  gameLengthVerdict,
  powerTakeaway,
  powerTitle,
  powerVerdict,
  roundedShares,
  teamGameLengthText,
  teamPowerText,
} from '@pick-league/ui/lib/outlook';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import type { Loadable } from '@pick-league/ui/lib/types';
import { cn } from '@pick-league/ui/lib/utils';
import { Button } from '@ui-sdk/react/button';
import { Loader2Icon } from 'lucide-react';

/** Draft reasons read better with their own names. */
const DRAFT_KIND_LABELS: Partial<Record<Reason['kind'], string>> = {
  base: 'Champion',
  matchup: 'Matchup',
  duo: 'Duo',
  with_comp: 'Synergy',
  side: 'Side',
};

/** Colours of the damage types (AD warm, AP violet, true neutral). */
const DAMAGE_COLOR = { physical: '#e8955a', magic: '#9b86f0', true: '#c9c9c9' } as const;

export interface OutlookSide {
  /** "Blue" / "Your team". */
  label: string;
  /** Text colour class of the side. */
  text: string;
  /** Background colour class of the side's bar. */
  bar: string;
}

/**
 * Win probability of the draft as it stands: a bar split between both sides, the reasons behind
 * it on hover (or keyboard focus). Keeps the previous figure, faded, while the next one loads.
 */
export function WinProbability({
  result,
  allies,
  enemies,
  onRetry,
  className,
}: {
  result: Loadable<DraftEvaluationResponse>;
  allies: OutlookSide;
  enemies: OutlookSide;
  onRetry?: () => void;
  className?: string;
}) {
  const data = result.status === 'idle' ? null : result.data;
  const loading = result.status === 'loading';
  if (result.status === 'error' && !data) {
    return (
      <div className={cn('flex items-center gap-2 text-[11px] text-muted-foreground', className)}>
        <span className="text-[10px] font-semibold tracking-[0.18em] uppercase">Win chance</span>
        <span>unavailable</span>
        {onRetry && (
          <Button className="underline hover:text-foreground" onClick={onRetry}>
            retry
          </Button>
        )}
      </div>
    );
  }
  const p = data?.winProbability ?? 0.5;
  const mine = Math.round(p * 1000) / 10;
  const theirs = Math.round((100 - mine) * 10) / 10;
  return (
    <Popover openOnHover delay={250} closeDelay={150}>
      <PopoverTrigger
        className={cn(
          'flex w-full items-center gap-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring',
          className,
        )}
      >
        <span className="shrink-0 text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          Win chance
        </span>
        <span className={cn('num w-11 shrink-0 text-right text-xs font-semibold', allies.text)}>
          <span className="sr-only">{allies.label}</span>
          {data ? `${mine.toFixed(1)}%` : '—'}
        </span>
        <span
          className={cn(
            'relative flex h-2 min-w-16 flex-1 bg-secondary transition-opacity',
            loading && 'opacity-50',
          )}
        >
          {data && (
            <>
              <span className={cn('h-full', allies.bar)} style={{ width: `${mine}%` }} />
              <span className={cn('h-full flex-1', enemies.bar)} />
            </>
          )}
          <span className="absolute inset-y-[-3px] left-1/2 w-px bg-foreground/60" />
        </span>
        <span className={cn('num w-11 shrink-0 text-xs font-semibold', enemies.text)}>
          <span className="sr-only">{enemies.label}</span>
          {data ? `${theirs.toFixed(1)}%` : '—'}
        </span>
        {loading && <Loader2Icon className="size-3 shrink-0 animate-spin text-muted-foreground" />}
      </PopoverTrigger>
      {data && (
        <PopoverContent className="w-[460px] gap-0" side="bottom" align="start">
          <div className="flex flex-col gap-3">
            <div className="flex items-baseline gap-2">
              <PopoverTitle className={cn('text-sm font-semibold', allies.text)}>
                {allies.label} {mine.toFixed(1)}%
              </PopoverTitle>
              <span className="text-[10px] tracking-wider text-muted-foreground uppercase">
                win chance · patch {patchesText(data.patchesUsed)}
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground">
              From high-elo matches: each champion's strength in its role, lane matchups and duos
              (each pair once), and in ranked games the side. Champions not picked yet count as
              average. Deltas are from {allies.label.toLowerCase()}'s point of view.
            </p>
            <ReasonList reasons={data.reasons} kindLabels={DRAFT_KIND_LABELS} />
          </div>
        </PopoverContent>
      )}
    </Popover>
  );
}

/**
 * A team's damage split: stacked AD / AP / true bar from its champions' average damage to
 * champions per minute; per-champion figures in the tooltip.
 */
export function DamageSplit({
  damage,
  lookup,
  className,
}: {
  damage: TeamDamage | null | undefined;
  lookup: StaticLookup | null;
  className?: string;
}) {
  const shares = damageShares(damage);
  const rounded = shares ? roundedShares(shares) : null;
  const title =
    shares && damage
      ? [
          `${damageLabel(shares)} · ${compact(Math.round(shares.perMinute))} damage/min`,
          ...damage.champions.map((c) => {
            const name = lookup?.champion(c.championId)?.name ?? `#${c.championId}`;
            return `${name}: ${Math.round(c.physical)} AD · ${Math.round(c.magic)} AP · ${Math.round(c.true)} true /min`;
          }),
        ].join('\n')
      : 'No champion picked yet';
  return (
    <div className={cn('flex flex-col gap-1', className)} title={title}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          Damage
        </span>
        <span className="num text-[10px] whitespace-nowrap text-muted-foreground">
          {shares ? `${compact(Math.round(shares.perMinute))}/min` : '—'}
        </span>
      </div>
      <span
        className="flex h-1.5 w-full bg-secondary"
        role="img"
        aria-label={shares ? `Damage: ${damageLabel(shares)}` : 'Damage: no champion yet'}
      >
        {shares &&
          (['physical', 'magic', 'true'] as const).map((k) => (
            <span
              key={k}
              className="h-full"
              style={{ width: `${shares[k] * 100}%`, background: DAMAGE_COLOR[k] }}
            />
          ))}
      </span>
      {rounded && (
        <span className="num text-[10px] whitespace-nowrap">
          <span style={{ color: DAMAGE_COLOR.physical }}>AD {rounded.physical}%</span>
          <span className="text-muted-foreground"> · </span>
          <span style={{ color: DAMAGE_COLOR.magic }}>AP {rounded.magic}%</span>
          <span className="text-muted-foreground"> · </span>
          <span style={{ color: DAMAGE_COLOR.true }}>true {rounded.true}%</span>
        </span>
      )}
    </div>
  );
}

/**
 * A team's early / late lean: the sum of its champions' win-rate deltas in short and long games.
 * Explains the draft and is not part of the win chance.
 */
export function GameLengthLine({
  profile,
  className,
}: {
  profile: TeamGameLength | null | undefined;
  className?: string;
}) {
  const text = teamGameLengthText(profile);
  const muted = !profile || profile.champions === 0 || text === 'No clear early or late lean';
  return (
    <div className={cn('flex flex-col gap-0.5', className)} title={gameLengthTitle(profile)}>
      <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
        Game length
      </span>
      <span className={cn('text-[10px]', muted && 'text-muted-foreground')}>{text}</span>
    </div>
  );
}

/**
 * A team's early / late power: the sums of its champions' power bands. Falls back to the
 * game-length line when the server sends no power (an older API).
 */
export function PowerLine({
  power,
  gameLength,
  className,
}: {
  power: TeamPower | null | undefined;
  gameLength: TeamGameLength | null | undefined;
  className?: string;
}) {
  if (!power) return <GameLengthLine profile={gameLength} className={className} />;
  const text = teamPowerText(power);
  const muted = power.champions === 0 || text === 'No clear early or late lean';
  return (
    <div className={cn('flex flex-col gap-0.5', className)} title={powerTitle(power)}>
      <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
        Power curve
      </span>
      <span className={cn('text-[10px]', muted && 'text-muted-foreground')}>{text}</span>
    </div>
  );
}

/** The takeaway from the teams' power bands, else from their game length. */
export function PowerTakeaway({
  power,
  gameLength,
  allies,
  enemies,
  own,
  className,
}: {
  power: DraftEvaluationResponse['power'] | null | undefined;
  gameLength: DraftEvaluationResponse['gameLength'] | null | undefined;
  allies: OutlookSide;
  enemies: OutlookSide;
  own: boolean;
  className?: string;
}) {
  if (!power) {
    return (
      <GameLengthTakeaway
        gameLength={gameLength}
        allies={allies}
        enemies={enemies}
        own={own}
        className={className}
      />
    );
  }
  const text = powerTakeaway(power, allies.label, enemies.label, own);
  if (!text) return null;
  const side = powerVerdict(power) === 'allies_scale' ? allies : enemies;
  return (
    <p
      className={cn('text-[11px]', side.text, className)}
      title="Compares how much each team's power curves gain late over early (from team gold and XP vs each role's average). Not part of the win chance."
    >
      {text}
    </p>
  );
}

/** Which side wants a long game, coloured like that side; nothing when neither clearly does. */
export function GameLengthTakeaway({
  gameLength,
  allies,
  enemies,
  own,
  className,
}: {
  gameLength: DraftEvaluationResponse['gameLength'] | null | undefined;
  allies: OutlookSide;
  enemies: OutlookSide;
  own: boolean;
  className?: string;
}) {
  const text = gameLengthTakeaway(gameLength, allies.label, enemies.label, own);
  if (!text || !gameLength) return null;
  const side = gameLengthVerdict(gameLength) === 'allies_scale' ? allies : enemies;
  return (
    <p
      className={cn('text-[11px]', side.text, className)}
      title="Compares how much each team gains from long games over short ones (its champions' win rates in games of each length). Not part of the win chance."
    >
      {text}
    </p>
  );
}
