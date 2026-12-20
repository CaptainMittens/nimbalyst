import { BrowserWindow, dialog } from 'electron';
import { z } from 'zod';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { SESSION_CONTROL, type ControlResult } from '../../../../shared/commandCenterControls';
import { resolveSenderRequestedWorkspace } from '../../../window/windowState';
import { safeHandle } from '../../../utils/ipcRegistry';
import { sessionControls } from '../commandCenterControls';
import { setQueuePaused } from '../queuePause';
import type { AIServiceContext } from './AIServiceContext';

const command = z.object({
  sessionId: z.string().min(1),
  workspacePath: z.string().min(1),
  action: z.enum(['pause', 'resume', 'stop', 'redirect']),
  hostTurnId: z.string().min(1).optional(),
  message: z.string().trim().min(1).optional(),
});
const actions = {
  pause: [
    'Pause queue',
    'Pending prompts will wait until you resume or restart the desktop app. Already claimed work continues. Direct messages and scheduled wakeups are unaffected.',
  ],
  resume: ['Resume queue', 'Pending prompts can run immediately. This does not restart an interrupted turn.'],
  stop: [
    'Stop session',
    'Interrupt this turn, stop pending prompts and cancel scheduled wakeups. Other sessions will continue.',
  ],
  redirect: ['Send direction', 'Send this instruction to the running turn now.'],
};
const pending = new Set<string>();
const changed = {
  success: false,
  message: 'Session or turn changed. Review its current state before trying again.',
};

export function registerCommandCenterControl(
  ctx: AIServiceContext,
  stop: (id: string, current: () => boolean) => Promise<{ success: boolean; error?: string }>,
  steer: (provider: string, id: string, message: string) => Promise<{ delivered: boolean | null }>,
) {
  safeHandle(SESSION_CONTROL, async (event, raw: unknown): Promise<ControlResult> => {
    const input = command.safeParse(raw);
    if (!input.success) return changed;
    const { sessionId: id, workspacePath, action, hostTurnId, message } = input.data;
    if (action === 'redirect' && !message) return { success: false, message: 'Enter a direction first.' };
    const win = BrowserWindow.fromWebContents(event.sender);
    const allowed = () =>
      !!win && !win.isDestroyed() && resolveSenderRequestedWorkspace(event, workspacePath) === workspacePath;
    if (!win || !allowed()) return changed;
    if (pending.has(id))
      return { success: false, message: 'Another control request is pending for this session.' };
    pending.add(id);
    try {
      const load = async () => {
        const session = await AISessionsRepository.get(id);
        if (
          !allowed() ||
          !session ||
          session.id !== id ||
          session.workspacePath !== workspacePath ||
          session.isArchived ||
          session.sessionType === 'workstream'
        )
          return null;
        return session;
      };
      const session = await load();
      if (!session) return changed;
      const current = () => {
        if (!allowed()) return false;
        const state = sessionControls(id, session.provider);
        if (action === 'pause' || action === 'resume') return state.queuePaused === (action === 'resume');
        return !!hostTurnId && hostTurnId === state.hostTurnId && (action === 'stop' || state.canRedirect);
      };
      if (!current()) return changed;
      const [label, description] = actions[action];
      const confirmation = await dialog.showMessageBox(win, {
        type: action === 'stop' ? 'warning' : 'question',
        message: label + ' for ' + (session.title || id) + '?',
        detail: [
          workspacePath,
          session.provider + ' · ' + id,
          description,
          action === 'redirect' ? message : undefined,
        ]
          .filter(Boolean)
          .join('\n\n'),
        buttons: ['Cancel', label],
        defaultId: 0,
        cancelId: 0,
      });
      if (confirmation.response !== 1) return { success: false, cancelled: true, message: 'Cancelled.' };
      const fresh = await load();
      if (!fresh || fresh.provider !== session.provider || !current()) return changed;
      if (action === 'pause') {
        setQueuePaused(id, true);
        return { success: true, message: 'Queue paused. Work already in progress continues.' };
      }
      if (action === 'resume') {
        setQueuePaused(id, false);
        const outcome = await ctx.driveQueuedPrompts(id, workspacePath, 'renderer-trigger');
        if (outcome.kind === 'failed')
          return { success: false, message: 'Queue resumed, but dispatch failed. ' + outcome.reason };
        return {
          success: true,
          message:
            outcome.kind === 'dispatched'
              ? 'Queue resumed and work dispatched.'
              : outcome.kind === 'deferred'
              ? 'Queue resumed. Dispatch deferred · ' + outcome.reason
              : 'Queue resumed. No pending work.',
        };
      }
      if (action === 'stop') {
        const result = await stop(id, current);
        return {
          success: result.success,
          message: result.success ? 'Stop request accepted.' : result.error || 'Stop could not be confirmed.',
        };
      }
      const { delivered } = await steer(session.provider, id, message!);
      return {
        success: delivered === true,
        message:
          delivered === true
            ? 'Direction delivered to the running turn.'
            : delivered === false
            ? 'Direction was not sent. Open the session to review.'
            : 'Delivery uncertain. Check the conversation before sending again.',
      };
    } catch {
      return {
        success: false,
        message: 'The host could not confirm the result. Check the session before trying again.',
      };
    } finally {
      pending.delete(id);
    }
  });
}
