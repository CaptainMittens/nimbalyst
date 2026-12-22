// @vitest-environment node
import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import type { SuperLoop, SuperLoopStatus } from '../../../../shared/types/superLoop';
import { processSuperEventAtom, setSuperLoopsAtom, superLoopAtom } from '../superLoop';

/** Makes a loop of the sidebar with the given status. */
const loopWith = (status: SuperLoopStatus) =>
  ({ id: 'loop-1', status, currentIteration: 1, maxIterations: 4, createdAt: 1, updatedAt: 1 }) as SuperLoop;

describe('processSuperEventAtom', () => {
  it.each<SuperLoopStatus>(['pending', 'paused', 'blocked'])('shows a %s loop as running when a pass starts', (status) => {
    const store = createStore();
    store.set(setSuperLoopsAtom, [loopWith(status)]);

    store.set(processSuperEventAtom, {
      type: 'iteration-started', superLoopId: 'loop-1', iterationId: 'pass-2', iterationNumber: 2, sessionId: 'session-2',
    });

    expect(store.get(superLoopAtom('loop-1'))).toMatchObject({ status: 'running', currentIteration: 2 });
  });
});
