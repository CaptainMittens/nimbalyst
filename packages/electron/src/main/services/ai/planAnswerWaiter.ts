import { ProviderFactory, type AIProviderType } from '@nimbalyst/runtime/ai/server';
import type { ExitPlanModeConfirmationProvider } from '@nimbalyst/runtime/ai/server/AIProvider';

export const PLAN_HAS_NO_WAITER =
  'The agent no longer waits for this plan. Send it a message to continue, or start a new session with the plan.';

/**
 * The provider whose agent waits for the answer to this plan, or null. A saved
 * answer hides the plan, so every path that saves one asks here first.
 */
export function findPlanWaiter(
  providerType: string | undefined,
  sessionId: string,
  requestId: string,
): ExitPlanModeConfirmationProvider | null {
  const provider = ProviderFactory.getProvider(
    (providerType ?? 'claude-code') as AIProviderType,
    sessionId,
  ) as Partial<ExitPlanModeConfirmationProvider> | null | undefined;
  return provider?.hasPendingExitPlanModeConfirmation?.(requestId)
    ? provider as ExitPlanModeConfirmationProvider
    : null;
}
