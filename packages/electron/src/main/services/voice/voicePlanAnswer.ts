import type { BrowserWindow } from 'electron';
import { requestFromRenderer } from '../../mcp/rendererRequest';

const PLAN_ANSWER_TIMEOUT_MS = 5000;

/**
 * Hand the renderer a spoken plan answer and wait for what became of it.
 *
 * The app refuses an answer that no agent waits for. Without the wait, voice
 * tells the user that the plan is approved when nothing happened.
 */
export async function answerPlanThroughRenderer(
  window: BrowserWindow | null | undefined,
  answer: { sessionId: string; promptId: string; promptType: string; response: unknown },
): Promise<{ success: boolean; error?: string }> {
  if (!window || window.isDestroyed()) {
    return { success: false, error: 'The Nimbalyst window is not available.' };
  }
  const result = await requestFromRenderer<{ success: boolean; error?: string }>(
    window,
    'voice-mode:respond-to-prompt',
    answer,
    { timeoutMs: PLAN_ANSWER_TIMEOUT_MS, resultChannelPrefix: 'voice-mode:respond-to-prompt-result' },
  );
  return result.status === 'responded'
    ? result.response
    : { success: false, error: 'The app did not confirm the plan answer. Check the plan card.' };
}
