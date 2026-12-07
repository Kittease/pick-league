import type { BuildResponse } from '@pick-league/shared';
import { BuildView } from '@pick-league/ui/components/build-view';
import { Button } from '@pick-league/ui/components/ui/button';
import {
  type BuildChoice,
  choiceEdited,
  choiceOf,
  draftComplete,
  draftPerks,
} from '@pick-league/ui/lib/rune-draft';
import { cn } from '@pick-league/ui/lib/utils';
import { CheckIcon, Loader2Icon, WandSparklesIcon } from 'lucide-react';
import { useState } from 'react';
import type { ApplyChoice, AppState } from '../../../core/app-state.ts';
import type { StaticLookup } from '../hooks/use-app';
import { DuoLane } from './duo-lane';

/** What a manual apply writes: the parts the user changed, the build's own for the rest. */
export function applyChoiceOf(
  choice: BuildChoice | null,
  build: BuildResponse | null,
): ApplyChoice {
  if (!choice || !build) return {};
  const edited = choiceEdited(choice, build);
  return {
    ...(edited.runes && draftComplete(choice.runes) ? { runes: draftPerks(choice.runes) } : {}),
    ...(edited.spells ? { spellIds: choice.spellIds } : {}),
  };
}

function ApplyBar({ state, choice }: { state: AppState; choice: ApplyChoice }) {
  const { apply, buildTarget, champSelect, settings } = state;
  if (state.inGame) {
    return (
      <span className="max-w-[340px] text-right text-[11px] leading-tight text-muted-foreground">
        Build as it was when champion select ended · shown until the game is over
      </span>
    );
  }
  const applying = apply.state === 'applying';
  const canApply =
    state.lcu.state === 'connected' && champSelect !== null && state.build.status === 'ok';
  return (
    <div className="flex items-center gap-3">
      <span className="max-w-[340px] text-right text-[11px] leading-tight text-muted-foreground">
        {apply.state === 'idle' &&
          (settings.autoApply
            ? buildTarget?.preview
              ? 'Runes + spells apply automatically when you lock in'
              : 'Waiting for the build to apply it'
            : 'Auto-apply is off')}
        {apply.state === 'applying' && 'Applying…'}
        {(apply.state === 'done' || apply.state === 'warning' || apply.state === 'error') && (
          <span
            className={cn(
              apply.state === 'done' && 'text-up',
              apply.state === 'warning' && 'text-gold',
              apply.state === 'error' && 'text-down',
            )}
          >
            {apply.auto ? 'Auto-applied: ' : ''}
            {apply.messages.join(' · ')}
          </span>
        )}
      </span>
      <Button
        size="sm"
        disabled={!canApply || applying}
        onClick={() => void window.pickleague.applyNow(choice)}
        data-agent-confirm="Writes the PickLeague rune page and sets your summoner spells in the League client"
      >
        {applying ? (
          <Loader2Icon data-icon="inline-start" className="animate-spin" />
        ) : apply.state === 'done' ? (
          <CheckIcon data-icon="inline-start" />
        ) : (
          <WandSparklesIcon data-icon="inline-start" />
        )}
        {choice.runes || choice.spellIds ? 'Apply your page + spells' : 'Apply runes + spells'}
      </Button>
    </div>
  );
}

export function BuildPanel({ state, lookup }: { state: AppState; lookup: StaticLookup | null }) {
  const { build, buildTarget } = state;
  const data = build.status === 'idle' ? null : build.data;
  // The user's runes and spells for this champion + role: null follows the recommendation,
  // which moves with the draft (every state update is a new object: keyed, not by identity).
  const key = data ? `${data.championId}|${data.role}` : '';
  const [edits, setEdits] = useState<{ key: string; choice: BuildChoice } | null>(null);
  const choice = data ? (edits?.key === key ? edits.choice : choiceOf(data)) : null;
  const onChoiceChange = (next: BuildChoice) => {
    if (!data) return;
    const edited = choiceEdited(next, data);
    setEdits(edited.runes || edited.spells ? { key, choice: next } : null);
  };
  // Bot lane: the duo's curves stay in view on the build too, champion select long.
  const duo = state.inGame ? null : <DuoLane state={state} lookup={lookup} compact />;
  if (!buildTarget) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {duo}
        <div className="grid flex-1 place-items-center p-8 text-center text-sm text-muted-foreground">
          <p className="max-w-sm">
            The build appears when you lock in. To look ahead, open a pick and choose “Preview
            build”.
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {duo}
      <BuildView
        championId={buildTarget.championId}
        build={build}
        lookup={lookup}
        mastery={state.mastery[buildTarget.championId]}
        badge={buildTarget.preview ? 'preview' : state.inGame ? 'in game' : 'locked in'}
        badgeTone={buildTarget.preview ? 'muted' : 'primary'}
        actions={<ApplyBar state={state} choice={applyChoiceOf(choice, data)} />}
        onRetry={() => void window.pickleague.refresh()}
        mySpells={state.champSelect?.mySpells ?? null}
        flashKey={state.settings.flashKey}
        {...(choice ? { choice, onChoiceChange } : {})}
      />
    </div>
  );
}
