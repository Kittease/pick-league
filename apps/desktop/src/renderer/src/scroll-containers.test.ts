import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/*
 * The window itself must never scroll: every view fits the window and scrolls inside its own
 * panels. A scroll container that is not positioned lets absolutely positioned descendants
 * (sr-only labels, the hidden inputs of radios and switches, badges) take their containing block
 * from outside it: they are then neither clipped nor scrolled by it and stretch the whole page,
 * which shows a second scroll bar next to the panel's. So every class string that makes a scroll
 * container also makes it `relative`. Layout cannot be measured in the test DOM, hence this check
 * on the sources of the renderer and of the shared UI package.
 */

const REPO = join(import.meta.dir, '../../../../..');
const ROOTS = ['apps/desktop/src/renderer/src', 'packages/ui/src'];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return e.name.endsWith('.tsx') && !e.name.endsWith('.test.tsx') ? [path] : [];
  });
}

const SCROLLS = /(^|[\s:])overflow(-[xy])?-(auto|scroll)(?=\s|$)/;
const POSITIONED = /(^|\s)(relative|absolute|fixed|sticky)(?=\s|$)/;

test('every scroll container is positioned, so nothing inside it can stretch the window', () => {
  const unpositioned: string[] = [];
  let scrollers = 0;
  for (const root of ROOTS) {
    for (const file of sources(join(REPO, root))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/(["'`])([^"'`\n]*?)\1/g)) {
        const classes = m[2] ?? '';
        if (!SCROLLS.test(classes)) continue;
        scrollers += 1;
        if (!POSITIONED.test(classes)) {
          const line = text.slice(0, m.index).split('\n').length;
          unpositioned.push(`${relative(REPO, file)}:${line}`);
        }
      }
    }
  }
  expect(scrollers).toBeGreaterThan(5);
  expect(unpositioned).toEqual([]);
});
