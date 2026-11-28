import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store/store';
import { render, screen, waitFor, cleanup, act } from '@testing-library/react';
import { HarnessCodexGapBanner } from '../HarnessCodexGapBanner';
import { harnessFileChangedCountAtom } from '../../../store/atoms/sessions';

type Status = { layerCount: number; provider: string; stopped: { reason: string; at: number } | null };

const BANNER_TEXT = /A crash of the Codex hook lets the call run/;

describe('HarnessCodexGapBanner', () => {
  const original = window.electronAPI;
  let invoke: ReturnType<typeof vi.fn>;

  /** Makes the mocked `ai:harness-status` channel answer with this status. */
  function status(next: Partial<Status>): void {
    const full: Status = { layerCount: 1, provider: 'openai-codex', stopped: null, ...next };
    invoke.mockImplementation((channel: string) =>
      Promise.resolve(channel === 'ai:harness-status' ? full : { success: true }),
    );
  }

  /** Renders the banner inside the shared store, as the app does. */
  function mount(provider: string) {
    return render(
      <Provider store={store}>
        <HarnessCodexGapBanner sessionId="s1" provider={provider} />
      </Provider>,
    );
  }

  /** Lets the status reply arrive and the banner re-render before a check. */
  async function settle(): Promise<void> {
    await act(async () => {});
  }

  beforeEach(() => {
    invoke = vi.fn();
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke } });
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: original });
  });

  it('shows the text for openai-codex with 1 layer', async () => {
    status({ layerCount: 1 });
    mount('openai-codex');
    await screen.findByText(BANNER_TEXT);
    expect(invoke).toHaveBeenCalledWith('ai:harness-status', 's1');
  });

  it('shows nothing for claude-code with 1 layer', async () => {
    status({ layerCount: 1, provider: 'claude-code' });
    const { container } = mount('claude-code');
    await settle();
    expect(container.firstChild).toBeNull();
  });

  it('shows nothing for openai-codex with 0 layers', async () => {
    status({ layerCount: 0 });
    const { container } = mount('openai-codex');
    await settle();
    expect(invoke).toHaveBeenCalledWith('ai:harness-status', 's1');
    expect(container.firstChild).toBeNull();
  });

  it('loads the status again when a harness file changes', async () => {
    status({ layerCount: 0 });
    const { container } = mount('openai-codex');
    await settle();
    expect(container.firstChild).toBeNull();
    status({ layerCount: 1 });
    act(() => store.set(harnessFileChangedCountAtom, (count) => count + 1));
    await screen.findByText(BANNER_TEXT);
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  });
});
