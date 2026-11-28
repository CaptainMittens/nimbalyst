import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store/store';
import { render, screen, waitFor, cleanup, act, fireEvent } from '@testing-library/react';
import { HarnessStopBar } from '../HarnessStopBar';
import { sessionProcessingAtom } from '../../../store/atoms/sessions';
import { initHarnessFileChangedListeners } from '../../../store/listeners/harnessFileChangedListener';

type Status = { layerCount: number; provider: string; stopped: { reason: string; at: number } | null };

describe('HarnessStopBar', () => {
  const original = window.electronAPI;
  let handlers: Map<string, (...args: any[]) => void>;
  let invoke: ReturnType<typeof vi.fn>;
  let stopListener: () => void;

  /** Makes the mocked `ai:harness-status` channel answer with this status. */
  function status(next: Partial<Status>): void {
    const full: Status = { layerCount: 1, provider: 'claude-code', stopped: null, ...next };
    invoke.mockImplementation((channel: string) =>
      Promise.resolve(channel === 'ai:harness-status' ? full : { success: true }),
    );
  }

  /** Renders the bar inside the shared store, as the app does. */
  function mount() {
    return render(
      <Provider store={store}>
        <HarnessStopBar sessionId="s1" />
      </Provider>,
    );
  }

  beforeEach(() => {
    handlers = new Map();
    invoke = vi.fn();
    const on = vi.fn((channel: string, handler: (...args: any[]) => void) => {
      handlers.set(channel, handler);
      return () => {
        handlers.delete(channel);
      };
    });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke, on } });
    stopListener = initHarnessFileChangedListeners();
  });

  afterEach(() => {
    cleanup();
    stopListener();
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: original });
  });

  it('Stop calls ai:harness-stop with the session id', async () => {
    status({ layerCount: 1, stopped: null });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /stop/i }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('ai:harness-stop', 's1', 'Stopped by the user'),
    );
  });

  it('a stopped session shows the reason and Resume calls ai:harness-resume', async () => {
    status({ layerCount: 1, stopped: { reason: 'rule no-rm', at: 1 } });
    mount();
    await screen.findByText('Session stopped. Reason: rule no-rm');
    fireEvent.click(screen.getByRole('button', { name: /resume/i }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:harness-resume', 's1'));
  });

  it('an empty stack renders nothing', async () => {
    status({ layerCount: 0, stopped: null });
    const { container } = mount();
    // Let the status reply arrive and the bar re-render before checking it is empty.
    await act(async () => {});
    expect(invoke).toHaveBeenCalledWith('ai:harness-status', 's1');
    expect(container.firstChild).toBeNull();
  });

  it('an ai:harness-file-changed event loads ai:harness-status again', async () => {
    status({ layerCount: 1, stopped: null });
    mount();
    await screen.findByRole('button', { name: /stop/i });
    invoke.mockClear();
    act(() => handlers.get('ai:harness-file-changed')!({ text: 'x' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:harness-status', 's1'));
  });

  it('loads ai:harness-status again when the session starts or ends a turn', async () => {
    status({ layerCount: 1, stopped: null });
    mount();
    await screen.findByRole('button', { name: /stop/i });
    invoke.mockClear();
    act(() => store.set(sessionProcessingAtom('s1'), true));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:harness-status', 's1'));
    act(() => store.set(sessionProcessingAtom('s1'), false));
  });
});
