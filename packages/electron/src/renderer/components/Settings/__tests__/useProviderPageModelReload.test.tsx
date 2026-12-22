// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { Provider, createStore } from 'jotai';

import {
  createCoalescedReload,
  providerIdsOnPage,
  useProviderPageModelReload,
} from '../useProviderPageModelReload';
import { modelCatalogChangeAtom } from '../../../store/atoms/modelCatalogAtoms';

describe('providerIdsOnPage', () => {
  it('names the two Claude lists that the Claude Agent page shows, and one provider for every other page', () => {
    expect(providerIdsOnPage('claude-code')).toEqual(['claude-code', 'claude-code-cli']);
    expect(providerIdsOnPage('openai-codex')).toEqual(['openai-codex']);
    expect(providerIdsOnPage('antigravity-gemini-agent')).toEqual(['antigravity-gemini-agent']);
  });
});

describe('createCoalescedReload', () => {
  /** A load that stays open until the test ends it. */
  function controlledLoad() {
    const open: Array<() => void> = [];
    const load = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          open.push(resolve);
        }),
    );
    return { load, finish: (index: number) => open[index]() };
  }

  it('runs one reload at a time, and a burst during a reload causes exactly one more after it', async () => {
    const { load, finish } = controlledLoad();
    const reload = createCoalescedReload(load);

    const all = reload();
    reload();
    reload();
    reload();
    expect(load).toHaveBeenCalledTimes(1);

    finish(0);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    // Three events came in during the first reload. They share this one rerun.
    reload();
    expect(load).toHaveBeenCalledTimes(2);

    finish(1);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(3));
    finish(2);
    await all;
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('starts a fresh reload for an event that comes after everything has finished', async () => {
    const { load, finish } = controlledLoad();
    const reload = createCoalescedReload(load);

    const first = reload();
    finish(0);
    await first;
    expect(load).toHaveBeenCalledTimes(1);

    const second = reload();
    expect(load).toHaveBeenCalledTimes(2);
    finish(1);
    await second;
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not stay blocked after a reload that throws', async () => {
    const load = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    const reload = createCoalescedReload(load);

    await expect(reload()).rejects.toThrow('boom');
    await reload();

    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not stay blocked after a load that throws before it returns a promise', async () => {
    const load = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => {
        throw new Error('boom');
      })
      .mockResolvedValue(undefined);
    const reload = createCoalescedReload(load);

    await expect(reload()).rejects.toThrow('boom');
    await reload();

    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('useProviderPageModelReload', () => {
  afterEach(() => {
    cleanup();
    delete (window as any).electronAPI;
  });

  type Row = { id: string; name: string };
  const grouped: Record<string, Row[]> = { 'openai-codex': [{ id: 'openai-codex:gpt-5', name: 'GPT 5' }] };

  /** Main's answer to ai:getAllModels. A test can hold the read open and end it later. */
  function installApi(
    read: (options?: { fresh?: boolean }) => Promise<unknown> = async () => ({ success: true, grouped }),
  ) {
    const aiGetAllModels = vi.fn(read);
    (window as any).electronAPI = { aiGetAllModels };
    return aiGetAllModels;
  }

  function mount(category: string, store = createStore()) {
    const sinks = { setLoading: vi.fn(), setAvailableModels: vi.fn() };
    const wrapper = ({ children }: { children: React.ReactNode }) => <Provider store={store}>{children}</Provider>;
    const { result } = renderHook(() => useProviderPageModelReload<Row>(category, sinks), { wrapper });
    return { store, sinks, reload: result.current };
  }
  const announce = (store: ReturnType<typeof createStore>, provider: string, version: number) =>
    act(() => {
      store.set(modelCatalogChangeAtom, { version, provider });
    });

  /** A read of ai:getAllModels that stays open until the test ends it. */
  function controlledRead() {
    const open: Array<() => void> = [];
    const read = () =>
      new Promise<unknown>((resolve) => {
        open.push(() => resolve({ success: true, grouped }));
      });
    return { read, finish: (index: number) => open[index]() };
  }

  it('reads the lists from the caches, with nothing cleared and no loading state, when the provider of the open page announces a new catalog', async () => {
    const aiGetAllModels = installApi();
    const { store, sinks } = mount('openai-codex');

    announce(store, 'openai-codex', 1);

    await vi.waitFor(() => expect(sinks.setAvailableModels).toHaveBeenCalledWith(grouped));
    expect(aiGetAllModels).toHaveBeenCalledTimes(1);
    expect(aiGetAllModels).toHaveBeenCalledWith({ fresh: false });
    expect(sinks.setLoading).not.toHaveBeenCalled();
  });

  it('does not read for the announcement that was already there when the page opened', () => {
    const aiGetAllModels = installApi();
    const store = createStore();
    store.set(modelCatalogChangeAtom, { version: 4, provider: 'openai-codex' });

    mount('openai-codex', store);

    expect(aiGetAllModels).not.toHaveBeenCalled();
  });

  it('reads again on the Claude Agent page for the Claude Code CLI list that the page also shows', () => {
    const aiGetAllModels = installApi();
    const { store } = mount('claude-code');

    announce(store, 'claude-code-cli', 1);

    expect(aiGetAllModels).toHaveBeenCalledTimes(1);
  });

  it('leaves the page alone when another provider announces a change, or the page is not a provider page', () => {
    const aiGetAllModels = installApi();
    const providerPage = mount('openai-codex');
    announce(providerPage.store, 'claude-code', 1);

    const otherPage = mount('notifications');
    announce(otherPage.store, 'openai-codex', 1);

    expect(aiGetAllModels).not.toHaveBeenCalled();
  });

  it('reads once more for a burst of announcements that arrive while a read is running', async () => {
    const { read, finish } = controlledRead();
    const aiGetAllModels = installApi(read);
    const { store } = mount('openai-codex');

    announce(store, 'openai-codex', 1);
    announce(store, 'openai-codex', 2);
    announce(store, 'openai-codex', 3);
    expect(aiGetAllModels).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish(0);
    });
    await vi.waitFor(() => expect(aiGetAllModels).toHaveBeenCalledTimes(2));
    await act(async () => {
      finish(1);
    });
    expect(aiGetAllModels).toHaveBeenCalledTimes(2);
  });

  it('hands out its reload, which waits for the rows to reach the page and shares the one-at-a-time line with the announcements', async () => {
    const { read, finish } = controlledRead();
    const aiGetAllModels = installApi(read);
    const { store, sinks, reload } = mount('openai-codex');

    const fromOutside = reload();
    // An announcement that comes while that read runs shares one more read after it.
    announce(store, 'openai-codex', 1);
    expect(aiGetAllModels).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish(0);
    });
    await vi.waitFor(() => expect(aiGetAllModels).toHaveBeenCalledTimes(2));
    expect(sinks.setAvailableModels).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish(1);
    });
    await fromOutside;

    expect(sinks.setAvailableModels).toHaveBeenCalledTimes(2);
    expect(aiGetAllModels).toHaveBeenCalledTimes(2);
    expect(aiGetAllModels).toHaveBeenLastCalledWith({ fresh: false });
  });
});
