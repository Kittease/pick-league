'use client';

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@pick-league/ui/components/ui/alert-dialog';
import { createAgent, registerTools } from '@ui-sdk/react/agent';
import { createConfirm } from '@ui-sdk/react/alert-dialog';
import { useEffect, useState } from 'react';

interface Question {
  /** The `data-agent-confirm` sentences of the step, joined by semicolons. */
  action: string;
}

function actionOf(payload: unknown): string {
  return typeof payload === 'object' && payload !== null && 'action' in payload
    ? String(payload.action)
    : '';
}

/**
 * Lets an assistant read and use the page's controls: the ui-sdk agent bridge, published as
 * WebMCP tools when the browser supports them. Steps on controls marked `data-agent-confirm`
 * wait for the person's answer in a dialog. Render it once, near the root.
 */
export function AgentBridge() {
  const [ask] = useState(() => createConfirm<Question>());

  useEffect(() => {
    const agent = createAgent({
      allow: (step) => !step.confirm || ask({ action: step.confirm }),
    });
    // The bridge's own `allow` already asks the person: asking here too would ask twice.
    return registerTools(agent, { allow: () => true });
  }, [ask]);

  return (
    <AlertDialog controller={ask.controller}>
      <AlertDialogContent>
        {(state) => (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>Let the assistant do this?</AlertDialogTitle>
              <AlertDialogDescription>{actionOf(state.payload)}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Not now</AlertDialogCancel>
              <AlertDialogCancel variant="default" value="confirm">
                Allow
              </AlertDialogCancel>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
