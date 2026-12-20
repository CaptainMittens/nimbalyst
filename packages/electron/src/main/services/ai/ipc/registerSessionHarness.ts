import { BrowserWindow, dialog } from 'electron';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { getSessionHarness } from '@nimbalyst/runtime/ai/server/harness';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { resolveSenderRequestedWorkspace } from '../../../window/windowState';
import { getAppSetting } from '../../../utils/store';
import { safeHandle } from '../../../utils/ipcRegistry';
import { invalidateHarnessApprovals } from '../harnessOneTimeAllow';
import { sessionHarnessRequest } from '../sessionHarness';
import { writeSessionStack } from '../sessionHarnessStorage';
import type { AIServiceContext } from './AIServiceContext';

export function registerSessionHarness(ctx: AIServiceContext) {
  safeHandle('ai:session-harness', async (event, input: { workspacePath: string }) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const authorized = () =>
      win &&
      !win.isDestroyed() &&
      typeof input?.workspacePath === 'string' &&
      resolveSenderRequestedWorkspace(event, input.workspacePath) === input.workspacePath;
    if (!win || !authorized()) throw new Error('Workspace unavailable in this window.');
    return sessionHarnessRequest(input, {
      async load(id) {
        const row = await AISessionsRepository.get(id);
        if (!authorized() || !row || row.isArchived || row.workspacePath !== input.workspacePath)
          throw new Error('Session unavailable in this workspace.');
        return {
          workspacePath: input.workspacePath,
          title: row.title,
          provider: row.provider,
          stack: await getSessionHarness(id),
          supported:
            row.provider !== 'openai-codex' ||
            getAppSetting<{ transport?: string }>('openaiCodex')?.transport !== 'sdk',
        };
      },
      busy: (id) =>
        ctx.sessionsProcessingQueue.has(id) ||
        ctx.streamingHandler.hasTurnInFlight(id) ||
        getSessionStateManager().getRunningSessionIds().includes(id),
      async confirm(detail) {
        const result = await dialog.showMessageBox(win, {
          type: 'question',
          message: 'Change live harness rules for this session?',
          detail,
          buttons: ['Cancel', 'Apply'],
          defaultId: 0,
          cancelId: 0,
        });
        return result.response === 1;
      },
      async write(id, stack) {
        await writeSessionStack(id, stack);
        invalidateHarnessApprovals(id);
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed()) window.webContents.send('ai:harness-file-changed', { sessionId: id });
        }
      },
    });
  });
}
