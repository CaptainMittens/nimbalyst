// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { ModelSourceStatus } from '@nimbalyst/runtime/ai/server/modelCatalog/types';

import { useModelSourceStatuses } from '../useModelSourceStatuses';
import {
  modelCatalogChangeAtom,
  modelSourceStatusChangeAtom,
} from '../../store/atoms/modelCatalogAtoms';

function status(provider: string, overrides: Partial<ModelSourceStatus> = {}): ModelSourceStatus {
  return {
    provider,
    state: 'up-to-date',
    origin: 'fresh',
    checking: false,
    checkedAt: 1_000,
    refreshedAt: 1_000,
    modelCount: 6,
    newModelIds: [],
    stale: false,
    ...overrides,
  };
}

type Reply = { success: boolean; statuses?: ModelSourceStatus[] };

function installApi(initial: ModelSourceStatus[]) {
  let respond: () => Promise<Reply> = async () => ({ success: true, statuses: initial });
  const invoke = vi.fn((channel: string) =>
    channel === 'ai:getModelSourceStatuses' ? respond() : Promise.resolve(undefined),
  );
  (window as any).electronAPI = { invoke };
  return {
    invoke,
    respondWith: (next: () => Promise<Reply>) => {
      respond = next;
    },
    reply: (statuses: ModelSourceStatus[]) => {
      respond = async () => ({ success: true, statuses });
    },
  };
}

function renderStatuses() {
  const store = createStore();
  const wrapper = ({ children }: { children: React.ReactNode }) => <Provider store={store}>{children}</Provider>;
  return { store, ...renderHook(() => useModelSourceStatuses(), { wrapper }) };
}

describe('useModelSourceStatuses', () => {
  afterEach(() => {
    cleanup();
    delete (window as any).electronAPI;
    vi.restoreAllMocks();
  });

  it('is not loaded until the first read ends, then keys the statuses by provider', async () => {
    installApi([status('claude-code'), status('openai-codex', { state: 'built-in', origin: 'built-in', modelCount: 0 })]);
    const { result } = renderStatuses();

    expect(result.current.loaded).toBe(false);
    expect(result.current.statuses).toEqual({});

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(Object.keys(result.current.statuses).sort()).toEqual(['claude-code', 'openai-codex']);
    expect(result.current.statuses['openai-codex'].state).toBe('built-in');
  });

  it('reads again when main announces a catalog change or a status change', async () => {
    const api = installApi([status('claude-code', { modelCount: 6 })]);
    const { result, store } = renderStatuses();
    await waitFor(() => expect(result.current.statuses['claude-code']?.modelCount).toBe(6));

    api.reply([status('claude-code', { modelCount: 7 })]);
    act(() => {
      store.set(modelCatalogChangeAtom, { version: 1, provider: 'claude-code' });
    });
    await waitFor(() => expect(result.current.statuses['claude-code'].modelCount).toBe(7));

    api.reply([status('claude-code', { modelCount: 7, checking: true })]);
    act(() => {
      store.set(modelSourceStatusChangeAtom, { version: 1, provider: 'claude-code' });
    });
    await waitFor(() => expect(result.current.statuses['claude-code'].checking).toBe(true));
  });

  it('reload() resolves only after the new statuses are in place', async () => {
    const api = installApi([status('claude-code', { modelCount: 6 })]);
    const { result } = renderStatuses();
    await waitFor(() => expect(result.current.statuses['claude-code']?.modelCount).toBe(6));

    api.reply([status('claude-code', { modelCount: 9 })]);
    await act(async () => {
      await result.current.reload();
    });

    expect(result.current.statuses['claude-code'].modelCount).toBe(9);
  });

  it('a slow read that started earlier does not overwrite the result of a later one', async () => {
    const stale = [status('claude-code', { modelCount: 1 })];
    const fresh = [status('claude-code', { modelCount: 2 })];
    let finishSlowRead!: () => void;
    const api = installApi(stale);
    api.respondWith(
      () =>
        new Promise<Reply>((resolve) => {
          finishSlowRead = () => resolve({ success: true, statuses: stale });
        }),
    );
    const { result } = renderStatuses();

    api.reply(fresh);
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.statuses['claude-code'].modelCount).toBe(2);

    await act(async () => {
      finishSlowRead();
    });
    expect(result.current.statuses['claude-code'].modelCount).toBe(2);
  });

  it('keeps the last statuses, still ends loading, and does not throw when a read fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const api = installApi([status('claude-code', { modelCount: 6 })]);
    const { result } = renderStatuses();
    await waitFor(() => expect(result.current.statuses['claude-code']?.modelCount).toBe(6));

    api.respondWith(async () => {
      throw new Error('ipc closed');
    });
    await act(async () => {
      await result.current.reload();
    });
    api.respondWith(async () => ({ success: false }));
    await act(async () => {
      await result.current.reload();
    });

    expect(result.current.statuses['claude-code'].modelCount).toBe(6);
    expect(errors).toHaveBeenCalled();
  });

  it('ends loading even when the very first read fails, so a page can stop waiting', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const api = installApi([]);
    api.respondWith(async () => {
      throw new Error('ipc closed');
    });
    const { result } = renderStatuses();

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.statuses).toEqual({});
  });
});
