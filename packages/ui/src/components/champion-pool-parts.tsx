'use client';

import { championPool } from '@pick-league/ui/lib/champion-pool';
import { createParts } from '@ui-sdk/react/primitive';

const {
  Root: ChampionPool,
  Section: ChampionPoolSection,
  Tile: ChampionPoolTile,
} = createParts(championPool, { root: 'div', section: 'div', tile: 'button' });

export { ChampionPool, ChampionPoolSection, ChampionPoolTile };
