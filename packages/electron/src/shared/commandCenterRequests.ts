import type { TranscriptViewMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptProjector';
import {
  isHumanTurnBoundary,
  isInteractiveWidgetTool,
  stripMcpPrefix,
} from '@nimbalyst/runtime/ai/server/interactivePromptTools';

export interface InboxRequest {
  key: string;
  kind: 'Permission' | 'Question' | 'Plan' | 'Commit' | 'Input';
  summary: string;
  createdAt: number;
}

// Use the same selection when listing a request and when opening it. Provider
// echoes replace their earlier row, even when the newest row closes the card.
export function* openRequestRows(messages: readonly TranscriptViewMessage[], answered: readonly string[] = []) {
  const seen = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.inheritedFrom) continue;
    if (isHumanTurnBoundary(message)) break;
    const tool = message.toolCall;
    const prompt = message.interactivePrompt;
    if (!tool && !prompt) continue;
    const name = stripMcpPrefix(tool?.toolName ?? '');
    const permission = prompt?.promptType === 'permission_request' || name === 'ToolPermission';
    const argsId = permission ? tool?.arguments?.requestId : undefined;
    const id = prompt?.requestId || (typeof argsId === 'string' && argsId) || tool?.providerToolCallId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (permission && answered.includes(id)) continue;
    if (prompt) {
      if (prompt.status !== 'pending') continue;
    } else if (
      !tool ||
      !isInteractiveWidgetTool(name) ||
      (tool.status && tool.status !== 'running') ||
      tool.result
    ) {
      continue;
    }
    const kind: InboxRequest['kind'] = permission
      ? 'Permission'
      : name === 'ExitPlanMode'
      ? 'Plan'
      : name === 'AskUserQuestion' || prompt?.promptType === 'ask_user_question'
      ? 'Question'
      : name === 'PromptForUserInput' || name === 'RequestUserInput'
      ? 'Input'
      : 'Commit';
    const createdAt = message.createdAt ? new Date(message.createdAt).getTime() : 0;
    // A provider can reuse a call ID on resume. Never redirect an older link to that new call.
    yield { index, key: JSON.stringify([kind, id, createdAt]), kind, createdAt };
  }
}
