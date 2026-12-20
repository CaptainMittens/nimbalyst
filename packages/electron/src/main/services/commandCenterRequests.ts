import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { openRequestRows, type InboxRequest } from '../../shared/commandCenterRequests';
import { describePendingPrompt } from './sessionSummaryPrompt';
import { sessionHasLivePrompt } from './voice/voicePromptLiveness';

interface Candidate {
  id: string;
  provider?: string;
  sessionType?: string;
  isArchived?: boolean;
  remoteHostDeviceId?: string;
  hasPendingInteractivePrompt?: boolean;
}

// Only expand local sessions that actually have a waiter. Old conversations
// can contain unfinished calls long after the process that asked has exited.
export async function withInboxRequests<T extends Candidate>(session: T) {
  if (
    !session.provider ||
    session.isArchived ||
    session.remoteHostDeviceId ||
    session.sessionType === 'workstream' ||
    !sessionHasLivePrompt(session.id, session.hasPendingInteractivePrompt)
  )
    return session;
  const pending = { ...session, hasPendingInteractivePrompt: true };
  if (!TranscriptMigrationRepository.hasService()) return pending;
  try {
    const messages = await TranscriptMigrationRepository.getService().getViewMessages(
      session.id,
      session.provider,
    );
    const requests: InboxRequest[] = [];
    for (const { index, ...request } of openRequestRows(messages)) {
      const { interactivePrompt, toolCall } = messages[index];
      const description = describePendingPrompt(
        interactivePrompt ?? {
          toolName: request.kind === 'Commit' ? 'developer_git_commit_proposal' : toolCall?.toolName,
          arguments: toolCall?.arguments,
        },
      );
      const summary = description || request.kind + ' requested';
      requests.push({ ...request, summary: summary.length > 240 ? summary.slice(0, 239) + '…' : summary });
    }
    return { ...pending, requests: requests.reverse() };
  } catch {
    // A refreshing or unavailable transcript must not hide the session.
    return pending;
  }
}
