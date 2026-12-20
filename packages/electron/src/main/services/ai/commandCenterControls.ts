import { ProviderFactory } from '@nimbalyst/runtime/ai/server';
import type { AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import type { SessionControls } from '../../../shared/commandCenterControls';
import { isQueuePaused } from './queuePause';

export function sessionControls(sessionId: string, provider: string): SessionControls {
  const state = getSessionStateManager().getSessionState(sessionId);
  const hostTurnId = state?.status === 'running' ? state.hostTurnId : undefined;
  const live = hostTurnId && ProviderFactory.getProvider(provider as AIProviderType, sessionId);
  return {
    hostTurnId,
    queuePaused: isQueuePaused(sessionId),
    canRedirect:
      !!live && typeof live.steerCurrentTurn === 'function' && live.getAgentCapabilities().midTurnInput === true,
  };
}
