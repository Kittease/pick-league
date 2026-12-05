import '@pick-league/ui/test/dom';
import { expect, test } from 'bun:test';
import { AgentBridge } from '@pick-league/ui/components/agent-bridge';
import { Button } from '@pick-league/ui/components/ui/button';
import { page } from '@pick-league/ui/test/dom';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

type Tool = { name: string; execute: (input: object) => Promise<unknown> };
const tools = new Map<string, Tool>();
Object.assign(document, {
  modelContext: {
    registerTool: async (tool: Tool) => {
      tools.set(tool.name, tool);
    },
    unregisterTool: async (name: string) => {
      tools.delete(name);
    },
  },
});

function Page({ onApply }: { onApply: () => void }) {
  return (
    <>
      <Button data-agent-confirm="Writes a rune page in the League client" onClick={onApply}>
        Apply now
      </Button>
      <AgentBridge />
    </>
  );
}

async function pressApply() {
  const actTool = tools.get('act');
  if (!actTool) throw new Error('the act tool is not registered');
  return (await actTool.execute({
    steps: [{ ref: 'Apply now', action: 'press' }],
  })) as { ok: boolean };
}

test('publishes the snapshot, query and act tools to a WebMCP browser', async () => {
  render(<Page onApply={() => {}} />);
  await act(async () => {});
  expect([...tools.keys()].sort()).toEqual(['act', 'query', 'snapshot']);
});

test('a marked control waits for the person, and runs only when they allow it', async () => {
  let applied = 0;
  render(<Page onApply={() => applied++} />);
  await act(async () => {});
  const user = userEvent.setup();

  const refused = pressApply();
  const dialog = await page().findByRole('alertdialog', { name: 'Let the assistant do this?' });
  expect(dialog.textContent).toContain('Writes a rune page in the League client');
  await user.click(page().getByRole('button', { name: 'Not now' }));
  expect((await refused).ok).toBe(false);
  expect(applied).toBe(0);

  const allowed = pressApply();
  await page().findByRole('alertdialog', { name: 'Let the assistant do this?' });
  await user.click(page().getByRole('button', { name: 'Allow' }));
  expect((await allowed).ok).toBe(true);
  expect(applied).toBe(1);
});
