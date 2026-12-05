import { expect, test } from 'bun:test';
import type { PowerCurve } from '@pick-league/shared';
import { PowerCurveChart } from '@pick-league/ui/components/power-curve-chart';
import { powerSummary } from '@pick-league/ui/lib/power';
import { page, runAgent } from '@pick-league/ui/test/dom';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';

const agent = createAgent();

/** Weaker than the role until minute 14, stronger after (pts/min / 100). */
const byMinute = Array.from({ length: 36 }, (_, m) => (m < 15 ? -0.005 : 0.004));
const byLevel = Array.from({ length: 18 }, (_, i) => (i < 9 ? -0.004 : 0.006));
const CURVE: PowerCurve = {
  byMinute,
  bands: { early: -0.05, mid: 0.02, late: 0.04, style: 'late' },
  games: 4200,
};

function chartPaths() {
  const svg = page().getByRole('img');
  return {
    svg,
    line: svg.querySelector('[data-slot="power-line"]')?.getAttribute('d') ?? '',
    overlay: svg.querySelector('[data-slot="power-overlay"]')?.getAttribute('d') ?? null,
  };
}

/** The y of every point of a path's commands. */
const ys = (d: string) => [...d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((m) => Number(m[2]));

test('an image named by its summary, which also shows under it', () => {
  render(<PowerCurveChart curve={CURVE} axis="minute" title={{ name: 'Fakechamp' }} />);
  const summary = powerSummary(CURVE, 'minute');
  expect(summary).toStartWith('Weaker until 14 min, stronger from 15 min (best +0.4 pts/min');
  expect(page().getByRole('img', { name: summary })).toBeTruthy();
  expect(page().getByText(summary)).toBeTruthy();
  expect(page().getByText('Fakechamp')).toBeTruthy();
  expect(page().getByText(/Not part of the score/)).toBeTruthy();
  expect(page().getByText('Early -5.0 · Mid +2.0 · Late +4.0')).toBeTruthy();
});

test('minutes without level points, even when levels are asked, and no toggle', () => {
  render(<PowerCurveChart curve={CURVE} axis="level" />);
  expect(page().getByText('min')).toBeTruthy();
  expect(page().queryByText('level')).toBeNull();
  expect(page().queryByRole('radiogroup')).toBeNull();
});

test('with level points the toggle starts on Level and switches to minutes', async () => {
  render(<PowerCurveChart curve={{ ...CURVE, byLevel }} axis="level" />);
  const user = userEvent.setup();
  expect(page().getByRole('radio', { name: 'Level' }).getAttribute('aria-checked')).toBe('true');
  expect(page().getByRole('img').getAttribute('aria-label')).toContain('level 10');
  await user.click(page().getByRole('radio', { name: 'Minute' }));
  expect(page().getByRole('img').getAttribute('aria-label')).toContain('15 min');
  expect(page().getByText('min')).toBeTruthy();
});

test('an agent switches the axis by name', async () => {
  render(<PowerCurveChart curve={{ ...CURVE, byLevel }} axis="level" />);
  const result = await runAgent(agent, [
    { ref: 'Power curve axis', action: 'setValue', args: ['minute'] },
  ]);
  expect(result.ok, result.error?.message).toBe(true);
  expect(page().getByRole('img').getAttribute('aria-label')).toContain('15 min');
});

test('the overlay draws a second, dashed path', () => {
  render(<PowerCurveChart curve={CURVE} axis="minute" />);
  expect(chartPaths().overlay).toBeNull();
  document.body.innerHTML = '';
  render(
    <PowerCurveChart
      curve={CURVE}
      axis="minute"
      overlay={{ name: 'Partnerchamp', curve: { ...CURVE, byMinute: byMinute.map((v) => -v) } }}
    />,
  );
  const { overlay } = chartPaths();
  expect(overlay).toStartWith('M');
  expect(page().getByText('Partnerchamp')).toBeTruthy();
});

test('a null breaks the line in two', () => {
  const gap = byMinute.map((v, m) => (m === 20 || m === 21 ? null : v));
  render(<PowerCurveChart curve={{ ...CURVE, byMinute: gap }} axis="minute" />);
  expect(chartPaths().line.match(/M/g)?.length).toBe(2);
});

test('values beyond ±1.5 pts/min are drawn on the edge', () => {
  const wild = byMinute.map((_, m) => (m < 18 ? 0.05 : -0.05));
  render(<PowerCurveChart curve={{ ...CURVE, byMinute: wild }} axis="minute" />);
  const { svg, line } = chartPaths();
  const yOf = (label: string) =>
    Number(
      [...svg.querySelectorAll('text')].find((t) => t.textContent === label)?.getAttribute('y'),
    );
  const [hi, lo] = [yOf('+1.5'), yOf('−1.5')];
  expect(Number.isFinite(hi) && Number.isFinite(lo)).toBe(true);
  const points = ys(line);
  expect(Math.min(...points)).toBeCloseTo(hi, 0);
  expect(Math.max(...points)).toBeCloseTo(lo, 0);
});

test('the arrow keys read the curve point by point', async () => {
  render(
    <PowerCurveChart
      curve={CURVE}
      axis="minute"
      title={{ name: 'Fakechamp' }}
      overlay={{ name: 'Partnerchamp', curve: CURVE }}
    />,
  );
  const user = userEvent.setup();
  await user.tab();
  const group = page().getByRole('group', { name: /Fakechamp power curve/ });
  expect(document.activeElement).toBe(group);
  expect(group.querySelector('[aria-live]')?.textContent).toBe(
    '0 min: -0.5 pts/min · Partnerchamp -0.5 pts/min',
  );
  await user.keyboard('{End}');
  expect(group.querySelector('[aria-live]')?.textContent).toContain('35 min: +0.4 pts/min');
  await user.keyboard('{ArrowLeft}');
  expect(group.querySelector('[aria-live]')?.textContent).toContain('34 min');
  await user.tab();
  expect(group.querySelector('[aria-live]')?.textContent).toBe('');
});
