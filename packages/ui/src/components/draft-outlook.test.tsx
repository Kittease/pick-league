import { expect, test } from 'bun:test';
import type { DraftEvaluationResponse } from '@pick-league/shared';
import { WinProbability } from '@pick-league/ui/components/draft-outlook';
import { page } from '@pick-league/ui/test/dom';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const evaluation: DraftEvaluationResponse = {
  patch: '99.1',
  patchesUsed: ['99.1'],
  winProbability: 0.537,
  reasons: [{ kind: 'side', label: 'Fake side edge', delta: 0.012, games: 0 }],
  damage: {
    allies: { physical: 0, magic: 0, true: 0, champions: [] },
    enemies: { physical: 0, magic: 0, true: 0, champions: [] },
  },
};

function renderWinChance() {
  render(
    <WinProbability
      result={{ status: 'ok', data: evaluation }}
      allies={{ label: 'Blue', text: 'text-blue', bar: 'bg-blue' }}
      enemies={{ label: 'Red', text: 'text-red', bar: 'bg-red' }}
    />,
  );
  // jsdom has no layout, so it joins the bar's parts without the spaces a browser puts in.
  return page().getByRole('button', { name: /^Win chance\s*Blue\s*53\.7%\s*Red\s*46\.3%$/ });
}

test('Enter opens the reasons, Escape closes them and focus goes back to the bar', async () => {
  const trigger = renderWinChance();
  const user = userEvent.setup();

  await user.tab();
  expect(document.activeElement).toBe(trigger);
  await user.keyboard('{Enter}');
  const reasons = await page().findByRole('dialog', { name: 'Blue 53.7%' });
  expect(reasons.textContent).toContain('Fake side edge');

  await user.keyboard('{Escape}');
  expect(page().queryByRole('dialog', { name: 'Blue 53.7%' })).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test('resting the pointer on the bar opens the reasons too', async () => {
  const trigger = renderWinChance();
  const user = userEvent.setup();

  await user.hover(trigger);
  const reasons = await page().findByRole('dialog', { name: 'Blue 53.7%' }, { timeout: 1500 });
  expect(reasons.textContent).toContain('Fake side edge');
});
