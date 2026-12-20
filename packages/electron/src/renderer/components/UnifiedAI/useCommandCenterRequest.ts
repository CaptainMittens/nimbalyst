import { useEffect, type RefObject } from 'react';
import { useAtomValue, useStore } from 'jotai';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import { enclosingRowIndex } from '@nimbalyst/runtime/ui/AgentTranscript/utils/promptMarkers';
import { commandCenterRequestAtom } from '../../store/atoms/commandCenterRequest';
import { openRequestRows } from '../../../shared/commandCenterRequests';
import { findUnansweredInteractivePrompt, recentPermissionAnswersAtom } from '../../store/atoms/sessions';
import { errorNotificationService } from '../../services/ErrorNotificationService';

export function useCommandCenterRequest(
  workspacePath: string,
  sessionId: string,
  session: SessionData | null,
  panel: RefObject<{ scrollToMessage(index: number, toolCallId?: string): void } | null>,
) {
  const request = useAtomValue(commandCenterRequestAtom);
  const store = useStore();
  useEffect(() => {
    if (!request || request.sessionId !== sessionId || request.workspacePath !== workspacePath) return;
    if (request.expiresAt <= Date.now()) {
      store.set(commandCenterRequestAtom, null);
      return;
    }
    if (!session || session.id !== sessionId || session.workspacePath !== workspacePath) return;
    const current = () => store.get(commandCenterRequestAtom) === request;
    // Wait for the virtual list's initial scroll to finish. Resolve the card
    // again on each transcript update, including answers arriving mid-jump.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (!current() || !panel.current) return;
        const { messages } = session;
        const answered = store.get(recentPermissionAnswersAtom(sessionId));
        const index = request.requestKey
          ? Array.from(openRequestRows(messages, answered)).find((item) => item.key === request.requestKey)?.index
          : findUnansweredInteractivePrompt(messages, answered);
        if (typeof index !== 'number') return;
        const row = (session.forkHistory?.length ?? 0) + enclosingRowIndex(messages, index);
        panel.current.scrollToMessage(row, messages[index].toolCall?.providerToolCallId ?? undefined);
        store.set(commandCenterRequestAtom, null);
      });
    });
    const timer = setTimeout(() => {
      if (!current()) return;
      store.set(commandCenterRequestAtom, null);
      errorNotificationService.showWarning(
        'Request unavailable',
        'The request may already be closed. Check the session for updates.',
      );
    }, Math.min(4000, request.expiresAt - Date.now()));
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [request, workspacePath, sessionId, session, panel, store]);
}
