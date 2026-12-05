import '@pick-league/ui/test/dom';
import { afterEach, expect, test } from 'bun:test';
import { championPool } from '@pick-league/ui/lib/champion-pool';
import { checkServer, mount } from '@ui-sdk/core/testing';

const COLUMNS = 4;
const TILE = 80;

// jsdom has no layout, and `mount` stubs measuring: give each tile its place in rows of four,
// mirrored in right-to-left text, as the browser draws the pool's CSS grid.
function layOut(root: Element) {
  const tiles = [...root.querySelectorAll<HTMLElement>('[data-slot="champion-pool-tile"]')];
  const rtl = root.closest('[dir]')?.getAttribute('dir') === 'rtl';
  tiles.forEach((tile, index) => {
    const column = rtl ? COLUMNS - 1 - (index % COLUMNS) : index % COLUMNS;
    const rect = DOMRect.fromRect({
      x: column * TILE,
      y: Math.floor(index / COLUMNS) * TILE,
      width: TILE,
      height: TILE,
    });
    tile.getBoundingClientRect = () => rect;
    tile.getClientRects = () => [rect] as unknown as DOMRectList;
  });
}

const NAMES = ['Annie', 'Brand', 'Corki', 'Draven', 'Ezreal', 'Fizz', 'Garen', 'Hecarim', 'Irelia'];
const MARKUP = `<root aria-label="Champions">${NAMES.map(
  (name, i) => `<tile value="${i + 1}" label="${name}">${name}</tile>`,
).join('')}</root>`;

function mountPool(onChoose: (value: string) => void = () => {}) {
  const pool = mount(championPool, { onChoose: (value: string) => onChoose(value) }, MARKUP);
  layOut(pool.root);
  return pool;
}

afterEach(() => document.documentElement.removeAttribute('dir'));

const focusedName = () => document.activeElement?.textContent;

test('one tab stop: Tab enters on the first tile and leaves the pool', async () => {
  const pool = mountPool();
  try {
    const tabbable = [...pool.root.querySelectorAll('[tabindex="0"]')];
    expect(tabbable.map((el) => el.textContent)).toEqual(['Annie']);
    await pool.keys('Tab');
    expect(focusedName()).toBe('Annie');
    await pool.keys('Tab');
    expect(pool.root.contains(document.activeElement)).toBe(false);
  } finally {
    pool.unmount();
  }
});

test('arrows follow the rows: right, down, left, up, and stay at an edge', async () => {
  const pool = mountPool();
  try {
    await pool.keys('Tab', 'ArrowRight');
    expect(focusedName()).toBe('Brand');
    await pool.keys('ArrowDown');
    expect(focusedName()).toBe('Fizz');
    await pool.keys('ArrowLeft');
    expect(focusedName()).toBe('Ezreal');
    await pool.keys('ArrowDown');
    expect(focusedName()).toBe('Irelia');
    await pool.keys('ArrowUp', 'ArrowUp');
    expect(focusedName()).toBe('Annie');
    const up = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
    document.activeElement?.dispatchEvent(up);
    expect(focusedName()).toBe('Annie');
    expect(up.defaultPrevented).toBe(true);
  } finally {
    pool.unmount();
  }
});

test('Home and End go to the first and last champion', async () => {
  const pool = mountPool();
  try {
    await pool.keys('Tab', 'End');
    expect(focusedName()).toBe('Irelia');
    await pool.keys('Home');
    expect(focusedName()).toBe('Annie');
  } finally {
    pool.unmount();
  }
});

test('right to left: Left goes to the next champion, as drawn', async () => {
  document.documentElement.setAttribute('dir', 'rtl');
  const pool = mountPool();
  try {
    await pool.keys('Tab', 'ArrowLeft');
    expect(focusedName()).toBe('Brand');
    await pool.keys('ArrowRight');
    expect(focusedName()).toBe('Annie');
  } finally {
    pool.unmount();
  }
});

test('Enter, Space and a click choose the champion, by its value', async () => {
  const chosen: string[] = [];
  const pool = mountPool((value) => chosen.push(value));
  try {
    await pool.keys('Tab', 'ArrowRight', 'Enter');
    await pool.keys('ArrowRight', 'Space');
    await pool.click(pool.part('tile', '9') as HTMLElement);
    expect(chosen).toEqual(['2', '3', '9']);
  } finally {
    pool.unmount();
  }
});

test('choose takes a name or a value, and refuses a champion not in the pool', () => {
  const chosen: string[] = [];
  const pool = mountPool((value) => chosen.push(value));
  try {
    pool.api.choose('draven');
    pool.api.choose('5');
    expect(chosen).toEqual(['4', '5']);
    expect(() => pool.api.choose('Zed')).toThrow('No champion "Zed" in this pool');
  } finally {
    pool.unmount();
  }
});

test('focusFirst enters the pool on its first tile', () => {
  const pool = mountPool();
  try {
    expect(pool.api.focusFirst()).toBe(true);
    expect(focusedName()).toBe('Annie');
  } finally {
    pool.unmount();
  }
});

test('renders on the server with exactly one tab stop', () => {
  const html = checkServer(championPool, {}, MARKUP);
  expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  expect(html).toContain('role="group"');
});
