import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandCenterActiveContext, useLiveCommandCenter } from '../useLiveCommandCenter';
import { readCommandCenter, type Project, type Snapshot } from '../commandCenterSessions';

vi.mock('../commandCenterSessions', () => ({ readCommandCenter: vi.fn() }));

const projects: Project[] = [{ name: 'One', path: '/one' }];
const snapshot = { rows: [], failed: [], partialSheets: [], runningKnown: true } as unknown as Snapshot;

function render(active: boolean) {
  return renderHook(() => useLiveCommandCenter(projects), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <CommandCenterActiveContext.Provider value={active}>{children}</CommandCenterActiveContext.Provider>
    ),
  });
}

// The context value is read on every render, so a rerender with a new wrapper value switches it.
function renderSwitchable(initial: boolean) {
  let active = initial;
  const view = renderHook(() => useLiveCommandCenter(projects), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <CommandCenterActiveContext.Provider value={active}>{children}</CommandCenterActiveContext.Provider>
    ),
  });
  return {
    ...view,
    setActive(next: boolean) {
      active = next;
      view.rerender();
    },
  };
}

describe('useLiveCommandCenter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(readCommandCenter).mockReset();
    vi.mocked(readCommandCenter).mockResolvedValue(snapshot);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not read sessions while Agent mode is not the active app mode', async () => {
    const view = render(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(95_000);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(readCommandCenter).not.toHaveBeenCalled();
    view.unmount();
  });

  it('stops the 30 second reconcile when Agent mode is left, and starts it again on return', async () => {
    const view = renderSwitchable(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(readCommandCenter).toHaveBeenCalledTimes(1);

    act(() => view.setActive(false));
    vi.mocked(readCommandCenter).mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(95_000);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(readCommandCenter).not.toHaveBeenCalled();

    act(() => view.setActive(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(readCommandCenter).toHaveBeenCalledTimes(1);

    vi.mocked(readCommandCenter).mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_500);
    });
    expect(readCommandCenter).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('starts no timer when Agent mode changes after the last project closes', async () => {
    let list = projects;
    let active = true;
    const view = renderHook(() => useLiveCommandCenter(list), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <CommandCenterActiveContext.Provider value={active}>{children}</CommandCenterActiveContext.Provider>
      ),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    list = [];
    act(() => view.rerender());
    expect(vi.getTimerCount()).toBe(0);
    active = false;
    act(() => view.rerender());
    active = true;
    act(() => view.rerender());
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });
});
