// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../index', () => ({ store: { set: vi.fn() } }));
vi.mock('../../atoms/superLoop', () => ({ processSuperEventAtom: {} }));

import { initSuperLoopListeners } from '../superLoopListeners';

/** Installs a fake `window.electronAPI` that records handlers and sent messages */
function installWindow() {
  const handlers = new Map<string, (data: any) => void>();
  const send = vi.fn();
  const invoke = vi.fn(async (channel: string) => (channel === 'super-loop:was-progress-tool-called' ? { called: true } : undefined));
  (globalThis as any).window = {
    electronAPI: {
      invoke,
      send,
      on: vi.fn((channel: string, handler: (data: any) => void) => {
        handlers.set(channel, handler);
        return () => {};
      }),
    },
  };
  return { handlers, send };
}

afterEach(() => {
  delete (globalThis as any).window;
});

describe('super loop iteration end', () => {
  const prompt = { superLoopId: 'loop-1', sessionId: 'session-1', prompt: 'go', worktreePath: '/w', workspaceId: '/w' };

  it('does not end the iteration on a completion that a wait release flagged', async () => {
    const { handlers, send } = installWindow();
    const stop = initSuperLoopListeners();
    try {
      const iteration = handlers.get('super-loop:iteration-prompt')!(prompt);
      await new Promise(resolve => setTimeout(resolve, 0));
      handlers.get('ai:streamResponse')!({ sessionId: 'session-1', isComplete: true, waitReleased: true });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(send).not.toHaveBeenCalledWith('super-loop:session-complete', 'session-1', true);
      // The iteration still waits: the resumed turn ends it later.
      handlers.get('ai:streamResponse')!({ sessionId: 'session-1', isComplete: true });
      await iteration;
      expect(send).toHaveBeenCalledWith('super-loop:session-complete', 'session-1', true);
    } finally {
      stop();
    }
  });

  it('ends the iteration on a plain completion', async () => {
    const { handlers, send } = installWindow();
    const stop = initSuperLoopListeners();
    try {
      const iteration = handlers.get('super-loop:iteration-prompt')!(prompt);
      await new Promise(resolve => setTimeout(resolve, 0));
      handlers.get('ai:streamResponse')!({ sessionId: 'session-1', isComplete: true });
      await iteration;
      expect(send).toHaveBeenCalledWith('super-loop:session-complete', 'session-1', true);
    } finally {
      stop();
    }
  });
});
