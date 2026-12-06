import type { PicksResponse, Position, PowerCurve } from '@pick-league/shared';
import { PowerCurveChart } from '@pick-league/ui/components/power-curve-chart';
import { duoHint, duoPlan, isBotLane, powerSummary } from '@pick-league/ui/lib/power';
import { cn } from '@pick-league/ui/lib/utils';
import type { AppState } from '../../../core/app-state.ts';
import type { StaticLookup } from '../hooks/use-app';

interface Laner {
  name: string;
  iconUrl: string | undefined;
  power: PowerCurve;
}

/**
 * The bot lane duo's curves from the latest picks: the user's champion (hovered or locked, a
 * pinned candidate) and the partner's (hovered or locked). Null outside the bot lane.
 */
export function duoLaners(
  state: AppState,
  lookup: StaticLookup | null,
): { role: Position; me: Laner | null; partner: Laner | null } | null {
  const view = state.champSelect;
  const data: PicksResponse | null = state.picks.status === 'idle' ? null : state.picks.data;
  const role = data?.role ?? view?.role;
  if (!role || !isBotLane(role)) return null;
  const laner = (championId: number, power: PowerCurve | undefined): Laner | null => {
    if (!power) return null;
    const champ = lookup?.champion(championId);
    return { name: champ?.name ?? `#${championId}`, iconUrl: champ?.iconUrl, power };
  };
  const myId = view?.me.championId ?? null;
  const mine = myId ? data?.candidates.find((c) => c.championId === myId) : undefined;
  // The server lists the allies of the duo role only (the support for an ADC, and back).
  const partner = data?.partners?.find((p) => isBotLane(p.role));
  return {
    role,
    me: mine && myId ? laner(myId, mine.power) : null,
    partner: partner ? laner(partner.championId, partner.power) : null,
  };
}

/**
 * Bot lane, all champion select long: the duo's power curves (the partner's, the user's on top
 * once both are known) and how to play the lane. Explains, never changes the picks.
 */
export function DuoLane({
  state,
  lookup,
  compact = false,
}: {
  state: AppState;
  lookup: StaticLookup | null;
  /** One short strip (build tab): a smaller chart, the plan only. */
  compact?: boolean;
}) {
  const laners = duoLaners(state, lookup);
  if (!laners) return null;
  const { me, partner } = laners;
  /** The partner's role: the other half of the bot lane. */
  const partnerRole = (role: Position): Position => (role === 'BOTTOM' ? 'UTILITY' : 'BOTTOM');
  const main = partner ?? me;
  const overlay = partner && me ? { curve: me.power, name: me.name } : undefined;
  let plan: string;
  let detail: string | null = null;
  if (me && partner) {
    plan = duoPlan(me, partner);
    detail = `${partner.name}: ${powerSummary(partner.power, 'level')} · ${me.name}: ${powerSummary(me.power, 'level')}`;
  } else if (partner) {
    plan =
      duoHint({ ...partner, role: partnerRole(laners.role) }, laners.role)?.text ??
      `${partner.name} has no timing edge: any partner fits`;
    detail = `${partner.name}: ${powerSummary(partner.power, 'level')}`;
  } else if (me) {
    plan = `Your partner has not picked yet: ${me.name} on its own`;
    detail = `${me.name}: ${powerSummary(me.power, 'level')}`;
  } else {
    plan = "Your duo's power curves show here as soon as you or your partner hover a champion";
  }
  return (
    <section
      aria-label="Bot lane duo"
      className={cn(
        'grid items-start gap-4 border-b border-border px-3 py-2.5',
        compact
          ? 'grid-cols-[minmax(0,200px)_minmax(0,1fr)] py-1.5'
          : 'grid-cols-[minmax(0,240px)_minmax(0,1fr)]',
      )}
    >
      {main ? (
        <PowerCurveChart
          curve={main.power}
          axis="level"
          width={compact ? 200 : 240}
          toggle={false}
          footnote={false}
          caption={false}
          title={{ name: main.name, iconUrl: main.iconUrl }}
          overlay={overlay}
        />
      ) : (
        <div className="grid h-[92px] place-items-center bg-card text-[11px] text-muted-foreground">
          No curve yet
        </div>
      )}
      <div className="flex min-w-0 flex-col gap-1.5 pt-1">
        <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          Bot lane duo
        </span>
        <p className="text-[13px] leading-snug">{plan}.</p>
        {detail && !compact && <p className="text-[11px] leading-snug">{detail}</p>}
        {!compact && (
          <p className="text-[11px] leading-snug text-muted-foreground">
            From gold and XP curves vs each role's average: a plan to prepare for. Matching styles
            did not win more in the data, so the picks keep their order.
          </p>
        )}
      </div>
    </section>
  );
}
