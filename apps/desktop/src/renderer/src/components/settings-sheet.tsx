import { EXPERIENCE_WINDOW_DAYS, POSITIONS, type Position, RIOT_NOTICE } from '@pick-league/shared';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@pick-league/ui/components/segmented-control';
import { Button } from '@pick-league/ui/components/ui/button';
import { Input } from '@pick-league/ui/components/ui/input';
import {
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@pick-league/ui/components/ui/sheet';
import { Switch } from '@pick-league/ui/components/ui/switch';
import { ROLE_LABEL } from '@pick-league/ui/lib/format';
import { cn } from '@pick-league/ui/lib/utils';
import { FieldDescription, FieldError, FieldLabel, Field as FieldRoot } from '@ui-sdk/react/field';
import { SettingsIcon } from 'lucide-react';
import { type ComponentProps, useEffect, useState } from 'react';
import type { AppState, Settings } from '../../../core/app-state.ts';
import { MY_CHAMPIONS } from '../../../core/my-champions.ts';
import { FLASH_KEYS, type FlashKey } from '../../../core/spells.ts';
import { ZOOM_LEVELS } from '../../../core/zoom.ts';
import { updateStatusText, useUpdateState } from '../hooks/use-update';

function update(patch: Partial<Settings>) {
  void window.pickleague.updateSettings(patch);
}

function Field({ className, ...props }: ComponentProps<typeof FieldRoot>) {
  return (
    <FieldRoot
      className={cn('flex flex-col gap-2 border-b border-border py-4', className)}
      {...props}
    />
  );
}

function Label({ className, ...props }: ComponentProps<typeof FieldLabel>) {
  return (
    <FieldLabel
      className={cn('text-xs font-semibold tracking-wide uppercase select-none', className)}
      {...props}
    />
  );
}

function Hint({ className, ...props }: ComponentProps<typeof FieldDescription>) {
  return <FieldDescription className={cn('text-xs text-muted-foreground', className)} {...props} />;
}

/** A setting turned on or off: its label and hint on the left, the switch on the right. */
function SwitchField({
  title,
  hint,
  checked,
  onChange,
  confirm,
}: {
  title: string;
  hint: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** What an assistant changing it does, for the person to allow (`data-agent-confirm`). */
  confirm?: string;
}) {
  return (
    <Field className="flex-row items-start justify-between gap-6">
      <div className="flex flex-col gap-1">
        <Label>{title}</Label>
        <Hint>{hint}</Hint>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} data-agent-confirm={confirm} />
    </Field>
  );
}

const ZOOM_TEXT = (z: number) => `${Math.round(z * 100)}%`;

/** Opens the settings; put it inside the `Sheet` that holds `SettingsContent`. */
export function SettingsTrigger() {
  return (
    <SheetTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Settings" />}>
      <SettingsIcon />
    </SheetTrigger>
  );
}

/**
 * The settings panel. Render it inside the same `Sheet` as `SettingsTrigger`, outside any parent
 * that styles text: the sheet renders in place (top layer) and inherits it.
 */
export function SettingsContent({ state }: { state: AppState }) {
  const { settings } = state;
  const [apiUrl, setApiUrl] = useState(settings.apiUrl);
  useEffect(() => setApiUrl(settings.apiUrl), [settings.apiUrl]);
  const urlValid = /^https?:\/\/\S+$/.test(apiUrl.trim());
  // Rendered with the header, so the "update ready" toast shows even with the sheet closed.
  const appUpdate = useUpdateState();

  return (
    <SheetContent className="w-[420px] sm:max-w-[420px]">
      <SheetHeader>
        <SheetTitle>Settings</SheetTitle>
        <SheetDescription>Saved on this computer.</SheetDescription>
      </SheetHeader>
      {/* Scrolls under the fixed header when zoomed in or on a short window. */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto px-4">
        <Field invalid={!urlValid}>
          <Label>API address</Label>
          <Hint>
            PickLeague's servers by default; change it only to use your own API (e.g.{' '}
            <span className="num">http://localhost:3000</span> in development).
          </Hint>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (urlValid) update({ apiUrl: apiUrl.trim() });
            }}
          >
            <Input className="num" value={apiUrl} onValueChange={setApiUrl} spellCheck={false} />
            <Button
              type="submit"
              variant="outline"
              disabled={!urlValid || apiUrl.trim() === settings.apiUrl}
              data-agent-confirm="Sends every request of PickLeague, with your mastery and recent games, to this other server"
            >
              Save address
            </Button>
          </form>
          <FieldError className="text-xs text-destructive">
            Enter an address starting with http:// or https://
          </FieldError>
        </Field>

        <SwitchField
          title="Apply runes and spells on lock-in"
          hint="Writes a “PickLeague” rune page and sets your summoner spells (Flash on the key chosen below). Never touches your other pages."
          checked={settings.autoApply}
          onChange={(v) => update({ autoApply: v })}
        />

        <Field className="flex-row items-start justify-between gap-6">
          <div className="flex flex-col gap-1">
            <Label>Flash key</Label>
            <Hint>Where Flash goes when spells are applied.</Hint>
          </div>
          <SegmentedControl<FlashKey>
            value={settings.flashKey}
            onValueChange={(k) => k && update({ flashKey: k })}
          >
            {FLASH_KEYS.map((k) => (
              <SegmentedControlItem key={k} value={k} className="num">
                {k}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </Field>

        <SwitchField
          title="Only champions I own"
          hint="Hide recommendations you can't pick (free rotation counts as owned)."
          checked={settings.ownedOnly}
          onChange={(v) => update({ ownedOnly: v })}
        />

        <SwitchField
          title="Rank picks for my mastery and recent games"
          hint={`Champions you know well and played recently move up. Your mastery points and your ranked games per champion over the last ${EXPERIENCE_WINDOW_DAYS} days are sent with the request, nothing else.`}
          checked={settings.masteryPicks}
          onChange={(v) => update({ masteryPicks: v })}
          confirm="Changes whether your mastery points and recent ranked games are sent with each picks request"
        />

        <SwitchField
          title="Show the champions I play first"
          hint={`Champions with ${MY_CHAMPIONS.minMasteryPoints / 1000}k+ mastery points or ${MY_CHAMPIONS.minRecentGames}+ ranked games in the last ${EXPERIENCE_WINDOW_DAYS} days get their own section above the other picks.`}
          checked={settings.myChampionsFirst}
          onChange={(v) => update({ myChampionsFirst: v })}
        />

        <Field>
          <Label>Role when none is assigned</Label>
          <Hint>Blind pick and custom games.</Hint>
          <SegmentedControl<Position>
            value={settings.fallbackRole}
            onValueChange={(p) => p && update({ fallbackRole: p })}
          >
            {POSITIONS.map((p) => (
              <SegmentedControlItem key={p} value={p}>
                {ROLE_LABEL[p]}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </Field>

        <Field>
          <Label>Zoom</Label>
          <Hint>
            Bigger text and icons on a large or distant screen. Also{' '}
            <span className="num">Ctrl +</span> / <span className="num">Ctrl −</span> /{' '}
            <span className="num">Ctrl 0</span>, or <span className="num">Ctrl</span> + mouse wheel.
          </Hint>
          <SegmentedControl
            value={String(settings.zoom)}
            onValueChange={(z) => z && update({ zoom: Number(z) })}
          >
            {ZOOM_LEVELS.map((z) => (
              <SegmentedControlItem key={z} value={String(z)} className="num">
                {ZOOM_TEXT(z)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </Field>

        {appUpdate && (
          <div className="flex items-start justify-between gap-6 border-b border-border py-4">
            <div className="flex flex-col gap-1">
              <p className="text-xs font-semibold tracking-wide uppercase">
                Version <span className="num">{appUpdate.currentVersion}</span>
              </p>
              <p className="text-xs text-muted-foreground" title={appUpdate.message ?? undefined}>
                {updateStatusText(appUpdate)}
              </p>
            </div>
            {appUpdate.status === 'ready' ? (
              <Button
                size="xs"
                onClick={() => window.pickleague.update.install()}
                data-agent-confirm="Quits PickLeague and installs the update"
              >
                Restart to update
              </Button>
            ) : (
              <Button
                size="xs"
                variant="outline"
                disabled={
                  appUpdate.status === 'disabled' ||
                  appUpdate.status === 'checking' ||
                  appUpdate.status === 'downloading'
                }
                onClick={() => window.pickleague.update.check()}
              >
                Check for updates
              </Button>
            )}
          </div>
        )}

        {/* Riot requires it in every product built on their data; here it takes no room on the
            app's own screens. */}
        <div className="flex flex-col gap-1 py-4">
          <p className="text-xs font-semibold tracking-wide uppercase">Legal</p>
          <p className="text-xs text-muted-foreground">{RIOT_NOTICE}</p>
        </div>
      </div>
    </SheetContent>
  );
}
