import { randomUUID } from 'node:crypto';
import { ipcMain, type BrowserWindow } from 'electron';

const PLAN_ANSWER_TIMEOUT_MS = 5000;

export interface VoicePlanAnswer {
  sessionId: string;
  promptId: string;
  promptType: string;
  response: unknown;
}

/**
 * Hand the renderer a spoken plan answer and wait for what became of it.
 *
 * The app refuses an answer that no agent waits for. Without the wait, voice
 * tells the user that the plan is approved when nothing happened.
 */
export function answerPlanThroughRenderer(
  window: BrowserWindow | null | undefined,
  answer: VoicePlanAnswer,
): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    if (!window || window.isDestroyed()) {
      resolve({ success: false, error: 'The Nimbalyst window is not available.' });
      return;
    }
    const resultChannel = `voice-mode:respond-to-prompt-result-${randomUUID()}`;
    const finish = (result: { success: boolean; error?: string }): void => {
      clearTimeout(timeout);
      ipcMain.removeListener(resultChannel, handleResult);
      resolve(result);
    };
    const handleResult = (
      event: Electron.IpcMainEvent,
      data: { success?: boolean; error?: string },
    ): void => {
      if (event.sender.id !== window.webContents.id) return;
      finish(data?.success === true
        ? { success: true }
        : { success: false, error: data?.error ?? 'The app did not save the answer.' });
    };
    const timeout = setTimeout(() => {
      finish({ success: false, error: 'The app did not confirm the plan answer. Check the plan card.' });
    }, PLAN_ANSWER_TIMEOUT_MS);

    ipcMain.on(resultChannel, handleResult);
    window.webContents.send('voice-mode:respond-to-prompt', { ...answer, resultChannel });
  });
}
