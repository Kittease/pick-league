import { expect, test } from 'bun:test';
import type { ChoiceAdaptation, RunesRecommendation, SpellOption } from '@pick-league/shared';
import { heatStyle, KeystoneAdaptations, RunePage } from '@pick-league/ui/components/rune-page';
import { SpellOptionList } from '@pick-league/ui/components/spell-options';
import { draftOf, type RuneDraft } from '@pick-league/ui/lib/rune-draft';
import { runeLookup } from '@pick-league/ui/test/runes';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

const cell = (id: number, impact: number, share = 0.5) => ({
  id,
  games: 1000,
  share,
  winRate: 0.5 + impact,
  delta: impact,
  impact,
  confidence: 0.8,
  reasons: [{ kind: 'base' as const, label: `Base record of ${id}`, delta: impact, games: 1000 }],
});

const RUNES: RunesRecommendation = {
  primaryTreeId: 8000,
  secondaryTreeId: 8400,
  runeIds: [8010, 9111, 9104, 8299, 8444, 8242],
  statShardIds: [5008, 5008, 5011],
  selectedPerkIds: [8010, 9111, 9104, 8299, 8444, 8242, 5008, 5008, 5011],
  games: 1000,
  winRate: 0.5,
  reasons: [],
  options: {
    keystones: [
      {
        ...cell(8010, 0.004, 0.9),
        primaryTreeId: 8000,
        minors: [cell(9111, 0), cell(9104, 0), cell(8299, 0)],
        secondaryTrees: [{ ...cell(8400, 0.002), runes: [cell(8444, 0.01), cell(8242, -0.01)] }],
        page: { secondaryTreeId: 8400, runeIds: [9111, 9104, 8299, 8444, 8242] },
      },
      {
        ...cell(8008, -0.03, 0.1),
        primaryTreeId: 8000,
        minors: [],
        secondaryTrees: [],
        page: { secondaryTreeId: 8300, runeIds: [9101, 9103, 8014, 8304, 8345] },
      },
    ],
    shards: [[cell(5008, 0)], [cell(5008, 0)], [cell(5013, 0.012), cell(5011, -0.002)]],
  },
};

function Page({ onChange }: { onChange?: (d: RuneDraft) => void }) {
  const [draft, setDraft] = useState(() => draftOf(RUNES));
  return (
    <RunePage
      runes={RUNES}
      draft={draft}
      onDraftChange={(d) => {
        setDraft(d);
        onChange?.(d);
      }}
      lookup={runeLookup()}
    />
  );
}

test('tint follows the impact: none at 0.0, green above, red below, full from 2 points', () => {
  expect(heatStyle(undefined)).toBeUndefined();
  expect(heatStyle(cell(1, 0.0004))).toBeUndefined();
  expect(heatStyle(cell(1, 0.01))?.backgroundColor).toContain('--up) 29%');
  expect(heatStyle(cell(1, -0.05))?.backgroundColor).toContain('--down) 50%');
});

test('the page shows every row with its impact, the recommended page checked', () => {
  render(<Page />);
  const keystones = screen.getByRole('radiogroup', { name: 'Keystone' });
  const lethal = within(keystones).getByRole('radio', { name: /Rune 8008, -3\.0 points/ });
  expect(lethal.getAttribute('aria-checked')).toBe('false');
  const conqueror = within(keystones).getByRole('radio', {
    name: /Rune 8010, \+0\.4 points, recommended/,
  });
  expect(conqueror.getAttribute('aria-checked')).toBe('true');
  // Never taken: no figure.
  expect(within(keystones).getByRole('radio', { name: /Rune 8005, rarely taken/ })).toBeTruthy();
  const defense = screen.getByRole('radiogroup', { name: 'Defense shard' });
  expect(within(defense).getByRole('radio', { name: /Tenacity, \+1\.2 points/ })).toBeTruthy();
  // The primary tree cannot be the secondary one.
  const secondary = screen.getByRole('radiogroup', { name: 'Secondary tree' });
  expect(
    within(secondary)
      .getByRole('radio', { name: /Tree 8000/ })
      .hasAttribute('disabled'),
  ).toBe(true);
});

test('choosing cells edits the page with the client rules', async () => {
  const drafts: RuneDraft[] = [];
  render(<Page onChange={(d) => drafts.push(d)} />);
  const user = userEvent.setup();
  await user.click(
    within(screen.getByRole('radiogroup', { name: 'Defense shard' })).getByRole('radio', {
      name: /Tenacity/,
    }),
  );
  expect(drafts.at(-1)?.shardIds).toEqual([5008, 5008, 5013]);
  await user.click(
    within(screen.getByRole('radiogroup', { name: 'Keystone' })).getByRole('radio', {
      name: /Rune 8008/,
    }),
  );
  expect(drafts.at(-1)).toMatchObject({
    keystoneId: 8008,
    minorIds: [9101, 9103, 8014],
    secondaryTreeId: 8300,
    secondaryIds: [8304, 8345],
    shardIds: [5008, 5008, 5013],
  });
  // The secondary column now shows the new tree's rows.
  const row1 = screen.getByRole('radiogroup', { name: 'Secondary row 1' });
  expect(
    within(row1)
      .getByRole('radio', { name: /Rune 8304/ })
      .getAttribute('aria-checked'),
  ).toBe('true');
});

const spell = (spellIds: [number, number], impact: number, share: number): SpellOption => ({
  spellIds,
  games: 1000,
  share,
  winRate: 0.5,
  delta: impact,
  impact,
  confidence: 0.8,
  reasons: [],
});

function Spells({ onSelect }: { onSelect: (ids: [number, number]) => void }) {
  const [selected, setSelected] = useState<[number, number]>([14, 4]);
  return (
    <SpellOptionList
      options={[spell([4, 3], 0.01, 0.2), spell([4, 14], 0.002, 0.8)]}
      selected={selected}
      recommended={[4, 14]}
      onSelect={(ids) => {
        setSelected(ids);
        onSelect(ids);
      }}
      lookup={runeLookup()}
    />
  );
}

test('a spell pair is chosen from the ranked list, the recommended one marked', async () => {
  const chosen: number[][] = [];
  render(<Spells onSelect={(ids) => chosen.push(ids)} />);
  const group = screen.getByRole('radiogroup', { name: 'Summoner spells' });
  const radios = within(group).getAllByRole('radio');
  expect(radios.map((r) => r.getAttribute('aria-label'))).toEqual([
    'Flash + Exhaust',
    'Flash + Ignite, recommended',
  ]);
  expect(radios[1]?.getAttribute('aria-checked')).toBe('true');
  await userEvent.setup().click(radios[0] as HTMLElement);
  expect(chosen).toEqual([[4, 3]]);
});

test('a spell pair shows its base value only: no context chip, whatever the API sent', () => {
  const vsThresh = {
    kind: 'matchup' as const,
    label: '+1.3% than usual vs Thresh (512 games)',
    delta: 0.013,
    games: 512,
  };
  render(
    <SpellOptionList
      options={[{ ...spell([4, 3], 0.004, 0.2), impact: 0.017, reasons: [vsThresh] }]}
      selected={[4, 14]}
      recommended={[4, 14]}
      onSelect={() => {}}
      lookup={runeLookup()}
    />,
  );
  expect(screen.queryByText(/than usual/)).toBeNull();
  const group = screen.getByRole('radiogroup', { name: 'Summoner spells' });
  expect(within(group).getByText(/\+0\.4/)).toBeTruthy();
  expect(within(group).queryByText(/\+1\.7/)).toBeNull();
});

test('a rune cell shows and is tinted by its base value, not a context-adjusted impact', () => {
  const shifted = { ...cell(1, 0.002), impact: 0.02 };
  expect(heatStyle(shifted)?.backgroundColor).toContain('--up) 12%');
});

const against = (
  what: string,
  share: number,
  otherShare: number,
  championId?: number,
): ChoiceAdaptation => ({
  kind: championId === undefined ? 'vs_comp' : 'matchup',
  label: `Taken in ${Math.round(share * 100)}% of games against ${what} (${Math.round(otherShare * 100)}% otherwise)`,
  share,
  otherShare,
  games: 1000,
  ...(championId === undefined ? { trait: 'TANKY' as const } : { championId }),
});

test('a spell pair says under its name how often it is taken against both enemy bot laners', () => {
  render(
    <SpellOptionList
      options={[
        spell([4, 7], 0.004, 0.8),
        {
          ...spell([4, 1], -0.001, 0.1),
          adaptations: [
            against('Leona', 0.63, 0.08, 89),
            against('tanky teams', 0.3, 0.1),
            against('Ashe', 0.42, 0.1, 22),
          ],
        },
      ]}
      selected={[4, 7]}
      recommended={[4, 7]}
      onSelect={() => {}}
      lookup={runeLookup()}
    />,
  );
  const group = screen.getByRole('radiogroup', { name: 'Summoner spells' });
  const [heal, cleanse] = within(group).getAllByRole('radio');
  expect(heal?.textContent).not.toContain('Taken in');
  // The clearest line, then the other lane opponent's; the team profile stays in the details.
  expect(cleanse?.textContent).toContain('Taken in 63% of games against Leona (8% otherwise)');
  expect(cleanse?.textContent).toContain('Taken in 42% of games against Ashe (10% otherwise)');
  expect(within(cleanse as HTMLElement).queryByText(/tanky teams/)).toBeNull();
  // The figures of the row are the pair's own: nothing moves with the lobby.
  expect(within(cleanse as HTMLElement).getByText('10%')).toBeTruthy();
});

test('keystones in this game: one row per keystone with a clear difference, taken more first', () => {
  const options = RUNES.options as NonNullable<RunesRecommendation['options']>;
  const [conqueror, lethalTempo] = options.keystones;
  const runes: RunesRecommendation = {
    ...RUNES,
    options: {
      ...options,
      keystones: [
        {
          ...(conqueror as (typeof options.keystones)[number]),
          adaptations: [against('Vayne', 0.24, 0.73, 67)],
        },
        {
          ...(lethalTempo as (typeof options.keystones)[number]),
          adaptations: [against('Vayne', 0.76, 0.2, 67), against('tanky teams', 0.5, 0.3)],
        },
      ],
    },
  };
  render(<KeystoneAdaptations runes={runes} lookup={runeLookup()} />);
  const rows = within(screen.getByRole('list', { name: 'Keystones in this game' }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);
  expect(rows).toEqual([
    'Rune 8008Taken in 76% of games against Vayne (20% otherwise)',
    'Rune 8010Taken in 24% of games against Vayne (73% otherwise)',
  ]);
});

test('keystones in this game: nothing without a clear difference', () => {
  const { container } = render(<KeystoneAdaptations runes={RUNES} lookup={runeLookup()} />);
  expect(container.textContent).toBe('');
});
