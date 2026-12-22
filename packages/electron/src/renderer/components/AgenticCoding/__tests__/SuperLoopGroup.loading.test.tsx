import { act, cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SuperLoop } from '../../../../shared/types/superLoop';
import { processSuperEventAtom, setSuperLoopsAtom } from '../../../store/atoms/superLoop';
import { SuperLoopGroup } from '../SuperLoopGroup';

const loop = {
  id: 'loop-1', worktreeId: 'tree-1', taskDescription: 'a task', status: 'running',
  currentIteration: 0, maxIterations: 4, createdAt: 1, updatedAt: 1,
} as SuperLoop;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SuperLoopGroup', () => {
  it('lists a pass that starts while the passes still load', async () => {
    let finishLoad = (_result: unknown) => {};
    const load = new Promise((resolve) => { finishLoad = resolve; });
    vi.stubGlobal('electronAPI', {
      invoke: (channel: string) => (channel === 'super-loop:get-with-iterations' ? load : Promise.resolve({ success: false })),
      on: () => () => {},
    });
    const store = createStore();
    store.set(setSuperLoopsAtom, [loop]);
    render(
      <Provider store={store}>
        <SuperLoopGroup
          loopId="loop-1" loop={loop} isExpanded isActive={false} activeSessionId={null}
          onToggle={() => {}} onSessionSelect={() => {}}
        />
      </Provider>,
    );

    act(() => store.set(processSuperEventAtom, {
      type: 'iteration-started', superLoopId: 'loop-1', iterationId: 'pass-1', iterationNumber: 1, sessionId: 'session-1',
    }));
    await act(async () => finishLoad({ success: true, loop: { ...loop, iterations: [] } }));

    expect(screen.queryAllByRole('button', { name: 'Iteration 1' })).toHaveLength(1);
  });
});
