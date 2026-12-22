// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { ipc } = vi.hoisted(() => ({ ipc: { current: null as unknown as EventEmitter } }));
vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  ipc.current = new Emitter();
  return { ipcMain: ipc.current };
});

import { answerPlanThroughRenderer } from '../voicePlanAnswer';

const ANSWER = { sessionId: 's1', promptId: 'p1', promptType: 'exit_plan_mode_request', response: { approved: true } };

/** A window whose renderer answers with `reply`, or stays silent. */
function windowThat(reply?: unknown) {
  const send = vi.fn((_channel: string, payload: { resultChannel: string }) => {
    if (reply !== undefined) ipc.current.emit(payload.resultChannel, {}, reply);
  });
  return { isDestroyed: () => false, webContents: { send } } as any;
}

afterEach(() => vi.useRealTimers());

describe('answerPlanThroughRenderer', () => {
  it('returns what the renderer reports, and sends the answer unchanged', async () => {
    const window = windowThat({ success: true });
    await expect(answerPlanThroughRenderer(window, ANSWER)).resolves.toEqual({ success: true });
    expect(window.webContents.send).toHaveBeenCalledWith('voice-mode:respond-to-prompt', expect.objectContaining(ANSWER));

    await expect(answerPlanThroughRenderer(windowThat({ success: false, error: 'no agent' }), ANSWER))
      .resolves.toEqual({ success: false, error: 'no agent' });
  });

  it('does not claim success for silence or a closed window', async () => {
    vi.useFakeTimers();
    const result = answerPlanThroughRenderer(windowThat(), ANSWER);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ success: false });
    await expect(answerPlanThroughRenderer({ isDestroyed: () => true } as any, ANSWER)).resolves.toMatchObject({ success: false });
  });
});
