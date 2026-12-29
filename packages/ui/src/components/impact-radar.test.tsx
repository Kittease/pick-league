import { expect, test } from 'bun:test';
import { ImpactPopover, ImpactRadar } from '@pick-league/ui/components/impact-radar';
import { IMPACT_AXIS_HINT, type ImpactAxes } from '@pick-league/ui/lib/impact';
import { page } from '@pick-league/ui/test/dom';
import { render, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const AXES: ImpactAxes = { fighting: 78, farming: 52, early: 61, vision: 34, objectives: 70 };
const OPPONENT: ImpactAxes = { fighting: 66, farming: 50, early: 61, vision: 42, objectives: 73 };
const MAIN = { label: 'You', axes: AXES };
const NAME = 'Impact by axis: Fighting 78, Farming 52, Early game 61, Vision 34, Objectives 70';

const shapes = () => {
  const svg = page().getByRole('img');
  return {
    main: svg.querySelector('[data-slot="radar-main"]'),
    reference: svg.querySelector('[data-slot="radar-reference"]'),
  };
};
/** The figures' rows, without the header. */
const rows = () =>
  within(page().getByRole('table', { name: 'Impact by axis' }))
    .getAllByRole('row')
    .slice(1)
    .map((row) => [
      within(row).getByRole('button').textContent,
      ...within(row)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ]);

test('two shapes, and the figures of both with their differences', () => {
  render(
    <ImpactRadar main={MAIN} reference={{ label: 'vs Fakechamp', axes: OPPONENT }} size={180} />,
  );
  expect(page().getByRole('img', { name: NAME })).toBeTruthy();
  const { main, reference } = shapes();
  expect(main).toBeTruthy();
  expect(reference).toBeTruthy();
  expect(rows()).toEqual([
    ['Fighting', '78', '66', '+12'],
    ['Farming', '52', '50', '+2'],
    ['Early game', '61', '61', '0'],
    ['Vision', '34', '42', '−8'],
    ['Objectives', '70', '73', '−3'],
  ]);
  // A difference within three points is not coloured.
  const tone = (text: string) => page().getByRole('cell', { name: text }).className;
  expect(tone('+12')).toContain('text-up');
  expect(tone('−8')).toContain('text-down');
  for (const even of ['+2', '−3']) expect(tone(even)).not.toMatch(/text-(up|down)/);
  for (const name of ['You', 'vs Fakechamp', 'Difference']) {
    expect(page().getByRole('columnheader', { name })).toBeTruthy();
  }
});

test('one shape and its figures alone without a reference', () => {
  render(<ImpactRadar main={MAIN} reference={null} size={180} />);
  expect(shapes().main).toBeTruthy();
  expect(shapes().reference).toBeNull();
  expect(rows()[0]).toEqual(['Fighting', '78']);
  expect(page().queryByRole('columnheader', { name: 'Difference' })).toBeNull();
});

test("each axis's name has its hint", () => {
  render(<ImpactRadar main={MAIN} reference={null} size={180} />);
  for (const [i, hint] of Object.values(IMPACT_AXIS_HINT).entries()) {
    const button = page().getAllByRole('button')[i] as HTMLElement;
    const tip = document.getElementById(button.getAttribute('aria-describedby') ?? '');
    expect(tip?.textContent).toBe(hint);
  }
});

test('0 and 100 are drawn at the centre and on the outer ring', () => {
  render(
    <ImpactRadar
      main={{ label: 'You', axes: { ...AXES, fighting: 100, farming: 0 } }}
      reference={null}
      size={220}
    />,
  );
  const points = shapes().main?.getAttribute('points')?.split(' ');
  expect(points).toHaveLength(5);
  expect(points?.slice(0, 2)).toEqual(['0,-74', '0,0']);
});

test('the popover opens from the keyboard without opening a hint, and gives the focus back', async () => {
  render(
    <ImpactPopover label="Impact 62: details" title="Impact 62" main={MAIN} reference={null}>
      62
    </ImpactPopover>,
  );
  const user = userEvent.setup();
  expect(page().queryByRole('img')).toBeNull();
  await user.tab();
  await user.keyboard('{Enter}');
  const dialog = await page().findByRole('dialog', { name: 'Impact 62' });
  expect(within(dialog).getByRole('img', { name: NAME })).toBeTruthy();
  expect(document.activeElement).toBe(dialog);
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(page().getByRole('button', { name: 'Impact 62: details' }));
});
