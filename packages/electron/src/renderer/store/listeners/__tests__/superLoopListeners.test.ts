// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const transcriptStore = vi.hoisted(() => ({ set: vi.fn(), get: vi.fn() }));

const loopStore = vi.hoisted(() => ({ set: vi.fn() }));

vi.mock('../../index', () => ({ store: loopStore }));
vi.mock('../../atoms/superLoop', () => ({ processSuperEventAtom: 'event', setSuperProgressAtom: 'progress' }));
vi.mock('@nimbalyst/runtime/store', () => ({ store: transcriptStore }));
vi.mock('../../atoms/sessions', () => ({ updateSessionStoreAtom: {}, sessionPromptAdditionsAtom: () => ({}) }));
vi.mock('../../atoms/sessionTranscript', () => ({
  agyActionRequiredAtom: () => ({}),
  sessionErrorAtom: () => ({}),
  sessionQueuedPromptsAtom: () => ({}),
  sessionStoppedPromptsAtom: () => ({}),
  streamCompletionSignalAtom: (sessionId: string) => `signal:${sessionId}`,
  transcriptEventSignalAtom: () => ({}),
}));

import { initSuperLoopListeners } from '../superLoopListeners';
import { initSessionTranscriptListeners } from '../sessionTranscriptListeners';

/** Installs a fake `window.electronAPI` that records handlers and sent messages */
function installWindow() {
  const handlers = new Map<string, (data: any) => void>();
  const send = vi.fn();
  const invoke = vi.fn(async (channel: string) => (channel === 'super-loop:was-progress-tool-called' ? { called: true } : undefined));
  (globalThis as any).window = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    electronAPI: {
      invoke,
      send,
      on: vi.fn((channel: string, handler: (data: any) => void) => {
        handlers.set(channel, handler);
        return () => {};
      }),
    },
  };
  return { handlers, send, invoke };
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

describe('super loop progress', () => {
  it('reads the progress file again after each loop event', async () => {
    const { handlers, invoke } = installWindow();
    loopStore.set.mockClear();
    const stop = initSuperLoopListeners();
    try {
      for (const progress of [{ currentIteration: 1, phase: 'planning' }, { currentIteration: 2, phase: 'building' }]) {
        invoke.mockResolvedValueOnce({ success: true, progress } as any);
        handlers.get('super-loop:event')!({ type: 'iteration-completed', superLoopId: 'loop-1' });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(invoke).toHaveBeenLastCalledWith('super-loop:get-progress', 'loop-1');
        expect(loopStore.set).toHaveBeenLastCalledWith('progress', { loopId: 'loop-1', progress });
      }
    } finally {
      stop();
    }
  });
});

describe('super loop blocked feedback signal', () => {
  it('does not move the stream completion signal on a completion that a wait release flagged', () => {
    const { handlers } = installWindow();
    transcriptStore.set.mockClear();
    const stop = initSessionTranscriptListeners();
    try {
      handlers.get('ai:streamResponse')!({ sessionId: 'session-1', isComplete: true, waitReleased: true });
      expect(transcriptStore.set).not.toHaveBeenCalled();
      // The resumed turn's own completion moves the signal.
      handlers.get('ai:streamResponse')!({ sessionId: 'session-1', isComplete: true });
      expect(transcriptStore.set).toHaveBeenCalledExactlyOnceWith('signal:session-1', expect.any(Function));
    } finally {
      stop();
    }
  });
});
