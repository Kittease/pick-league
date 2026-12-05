import {
  type ChangeDetails,
  createController,
  createRovingFocus,
  definePrimitive,
  dispatch,
  elements,
  selects,
  spatialMove,
} from '@ui-sdk/core';

/**
 * The draft planner's champion pool: tiles that wrap into rows, in sections, one tab stop for the
 * whole pool. Arrows go to the nearest tile on screen (rows, sections), Home and End to the first
 * and last tile, Enter or Space chooses the focused champion (ban or pick it, the app decides).
 */

type ChampionPoolChooseReason = 'item-press';

interface ChampionPoolOptions {
  /** A champion was pressed, or chosen by an agent: `value` is its tile's `value`. */
  onChoose?: (value: string, details: ChangeDetails<ChampionPoolChooseReason>) => void;
  /** From `createChampionPoolController()`, to move focus into the pool from outside. */
  controller?: ChampionPoolController;
}

interface TileProps {
  value: string;
  /** The champion's name: what an agent and typeahead call it. */
  label: string;
}

interface PoolState {
  focused: string | null;
}

function createChampionPoolController() {
  return createController<{
    /** Focuses the first tile; false when the pool is empty. */
    focusFirst: () => boolean;
  }>();
}
type ChampionPoolController = ReturnType<typeof createChampionPoolController>;

const nearest = spatialMove();

const championPool = definePrimitive({
  name: 'champion-pool',
  options: { onChoose: 'callback', controller: 'value' },
  state: (_options: ChampionPoolOptions): PoolState => ({ focused: null }),
  api: (context) => {
    const roving = createRovingFocus<PoolState, TileProps>(context, {
      slot: 'tile',
      key: 'focused',
      // Past an edge the arrow is still the pool's: the page doesn't scroll.
      move: (event, group) =>
        nearest(event, group) ?? (event.key.startsWith('Arrow') ? group.from.key : undefined),
    });
    const items = () =>
      elements<TileProps>(context, 'tile').map((tile) => ({
        value: tile.key,
        label: tile.props.label,
      }));
    return {
      roving,
      items,
      /** Chooses a champion by its value or its name. */
      choose(champion: string, event?: Event) {
        const wanted = champion.trim().toLowerCase();
        const all = items();
        const item = all.find((i) => i.value === champion || i.label.toLowerCase() === wanted);
        if (!item) {
          throw new Error(
            `No champion "${champion}" in this pool. Find one with query({ within }) on the pool.`,
          );
        }
        dispatch(context, 'onChoose', item.value, { reason: 'item-press', event });
      },
      focusFirst() {
        const first = roving.items()[0];
        if (!first) return false;
        roving.focus(first.key);
        return true;
      },
    };
  },
  slots: (slot) => ({
    root: slot({ role: 'group' }),
    section: slot({ role: 'group' }),
    tile: slot<TileProps, PoolState>({
      role: 'button',
      focus: 'roving',
      props: { value: 'string', label: 'string' },
      selects: selects({ focused: ({ key }) => [key, null] }),
      attrs: (state, part) => ({
        type: 'button',
        tabindex: part.api.roving.tabIndex(state, part),
      }),
      press: ({ api, key }, event) => api.choose(key, event),
      on: {
        keydown: (event, { el, api }) => {
          if (el) api.roving.keydown(event as KeyboardEvent, el);
        },
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  }),
  agent: { actions: ['choose'], items: (api) => api.items() },
});

export {
  type ChampionPoolChooseReason,
  type ChampionPoolController,
  type ChampionPoolOptions,
  championPool,
  createChampionPoolController,
};
