'use client';

import { PLATFORMS, type Platform } from '@pick-league/shared';
import { Button } from '@pick-league/ui/components/ui/button';
import { Input } from '@pick-league/ui/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@pick-league/ui/components/ui/select';
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field';
import { SearchIcon } from 'lucide-react';
import { type Ref, useState } from 'react';
import { historyHref, parseRiotIdInput } from '@/lib/history-path';

const PLATFORM_LABEL: Record<Platform, string> = { KR: 'KR', EUW1: 'EUW', NA1: 'NA', VN2: 'VN' };

const PLATFORM_STORAGE_KEY = 'pickleague.historyPlatform';
const DEFAULT_PLATFORM: Platform = 'EUW1';

/** The server last searched on, remembered in this browser (as the tier list's filters are). */
export function storedPlatform(): Platform {
  try {
    const stored = localStorage.getItem(PLATFORM_STORAGE_KEY);
    return PLATFORMS.find((p) => p === stored) ?? DEFAULT_PLATFORM;
  } catch {
    return DEFAULT_PLATFORM;
  }
}

function storePlatform(platform: Platform): void {
  try {
    localStorage.setItem(PLATFORM_STORAGE_KEY, platform);
  } catch {
    // Storage unavailable: the choice only lasts for this page.
  }
}

/**
 * The look-up of a player by Riot ID: server, `Name#TAG` and a submit button on one row, the
 * error under the field. A valid entry navigates to the player's page (`onNavigate`); an invalid
 * one only says why.
 */
export function HistorySearch({
  defaultPlatform,
  defaultText = '',
  initialError = null,
  onNavigate,
  inputRef,
}: {
  defaultPlatform: Platform;
  defaultText?: string;
  /** Shown until the text changes (a link that names no player). */
  initialError?: string | null;
  onNavigate: (href: string) => void;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const [platform, setPlatform] = useState(defaultPlatform);
  const [text, setText] = useState(defaultText);
  const [error, setError] = useState(initialError);

  return (
    <search aria-label="Ranked history" className="shrink-0 border-b border-border">
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const riotId = parseRiotIdInput(text);
          if (!riotId.ok) {
            setError(riotId.message);
            return;
          }
          storePlatform(platform);
          onNavigate(historyHref({ platform, gameName: riotId.gameName, tagLine: riotId.tagLine }));
        }}
        // One row at every width: the select and the button keep their size, the field takes the
        // rest up to ~420 px. The error sits under the field, on the grid's second row.
        className="grid grid-cols-[4.5rem_minmax(0,26rem)_auto] items-center justify-start gap-x-3 px-3 py-2 sm:px-4"
      >
        <Select
          value={platform}
          items={PLATFORMS.map((p) => ({ value: p, label: PLATFORM_LABEL[p] }))}
          onValueChange={(v) => {
            if (v === null) return;
            setPlatform(v);
            storePlatform(v);
          }}
        >
          <SelectTrigger size="sm" aria-label="Server" className="h-8 w-full text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false} align="start">
            {PLATFORMS.map((p) => (
              <SelectItem key={p} value={p} className="text-xs">
                {PLATFORM_LABEL[p]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {/* `contents`: the field's input and error take their own cells of the row's grid. */}
        <Field invalid={error ? true : undefined} className="contents">
          <FieldLabel className="sr-only">Riot ID</FieldLabel>
          <span className="flex min-w-0 items-center gap-2">
            <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              ref={inputRef}
              value={text}
              onValueChange={(value) => {
                setText(value);
                setError(null);
              }}
              placeholder="Riot ID: Name#TAG"
              autoComplete="off"
              spellCheck={false}
              className="h-8 text-sm md:text-sm"
            />
          </span>
          {error && (
            <FieldError
              match
              className="col-start-2 row-start-2 pt-1 pl-5.5 text-xs text-destructive"
            >
              {error}
            </FieldError>
          )}
        </Field>
        <Button type="submit" size="sm" className="h-8 px-3">
          Look up
        </Button>
      </form>
    </search>
  );
}
