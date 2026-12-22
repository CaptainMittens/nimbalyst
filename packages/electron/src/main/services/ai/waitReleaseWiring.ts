import { ProviderFactory } from '@nimbalyst/runtime/ai/server';
import type { WaitReleaseFacts } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { logger } from '../../utils/logger';
import { getSettingsService } from '../SettingsService';
import { configureWaitRelease } from './waitRelease';

/**
 * Names the two wait-release methods of a Claude Code provider
 *
 * Attributes:
 *     getWaitReleaseFacts::() => WaitReleaseFacts | null
 *         Reads what the release check needs from the live process.
 *     releaseWaitingTurn::() => void
 *         Closes the process of a turn that waits for an answer.
 */
interface WaitReleaseProvider {
  getWaitReleaseFacts?: () => WaitReleaseFacts | null;
  releaseWaitingTurn?: () => void;
}

/**
 * Finds the Claude Code provider of a session
 *
 * Args:
 *     sessionId::string
 *         The session to look up.
 *
 * Returns:
 *     WaitReleaseProvider | null
 *         The provider of the session. `null` when the session has none.
 */
function getWaitReleaseProvider(sessionId: string): WaitReleaseProvider | null {
  return ProviderFactory.getProvider('claude-code', sessionId) as WaitReleaseProvider | null;
}

/**
 * Connects the wait release to the setting, the providers and the session state
 *
 * This only stores functions. It reads no setting and no provider until a
 * question wait starts a timer.
 */
export function wireWaitRelease(): void {
  configureWaitRelease({
    minutes: () => getSettingsService().get('ai.waitReleaseMinutes'),
    facts: (sessionId) => getWaitReleaseProvider(sessionId)?.getWaitReleaseFacts?.() ?? null,
    closeProcess: (sessionId) => {
      const provider = getWaitReleaseProvider(sessionId);
      if (!provider?.releaseWaitingTurn) {
        throw new Error(`No Claude Code provider to release for session ${sessionId}`);
      }
      provider.releaseWaitingTurn();
    },
    setNotStreaming: (sessionId) => {
      void getSessionStateManager().updateActivity({ sessionId, isStreaming: false }).catch((error) => {
        logger.main.warn(`[WaitRelease] Could not clear the streaming flag of ${sessionId}: ${String(error)}`);
      });
    },
    setIdle: (sessionId) => getSessionStateManager().interruptSession(sessionId),
    log: (line) => logger.main.info(line),
  });
}
