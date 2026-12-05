/** Helpers for component tests (`*.test.tsx`), which run in the DOM `preload.ts` installs. */
import { afterEach } from 'bun:test';
import { cleanup, within } from '@testing-library/react';
import type { AgentStep, createAgent } from '@ui-sdk/react/agent';

afterEach(cleanup);

/** Testing Library queries on the whole page. */
export function page() {
  return within(document.body);
}

/**
 * Runs agent steps as in a browser. Inside React's `act` scope, renders wait for the scope to end,
 * so the agent would check a controlled value before the app's state update reaches the DOM.
 */
export async function runAgent(agent: ReturnType<typeof createAgent>, steps: AgentStep[]) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    const result = await agent.act({ steps });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return result;
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  }
}
