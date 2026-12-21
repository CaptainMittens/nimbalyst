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
});

describe('useProviderPageModelReload', () => {
  afterEach(cleanup);

  function mount(category: string, reload: () => Promise<void>, store = createStore()) {
    const wrapper = ({ children }: { children: React.ReactNode }) => <Provider store={store}>{children}</Provider>;
    renderHook(() => useProviderPageModelReload(category, reload), { wrapper });
    return store;
  }
  const announce = (store: ReturnType<typeof createStore>, provider: string, version: number) =>
    act(() => {
      store.set(modelCatalogChangeAtom, { version, provider });
    });

  it('reloads when the provider of the open page announces a new catalog', () => {
    const reload = vi.fn(async () => {});
    const store = mount('openai-codex', reload);

    announce(store, 'openai-codex', 1);

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload for the announcement that was already there when the page opened', () => {
    const reload = vi.fn(async () => {});
    const store = createStore();
    store.set(modelCatalogChangeAtom, { version: 4, provider: 'openai-codex' });

    mount('openai-codex', reload, store);

    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads the Claude Agent page for the Claude Code CLI list that the page also shows', () => {
    const reload = vi.fn(async () => {});
    const store = mount('claude-code', reload);

    announce(store, 'claude-code-cli', 1);

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('leaves the page alone when another provider announces a change, or the page is not a provider page', () => {
    const reload = vi.fn(async () => {});
    const providerPage = mount('openai-codex', reload);
    announce(providerPage, 'claude-code', 1);

    const otherPage = mount('notifications', reload);
    announce(otherPage, 'openai-codex', 1);

    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads once for a burst of announcements that arrive while a reload is running', async () => {
    const open: Array<() => void> = [];
    const reload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          open.push(resolve);
        }),
    );
    const store = mount('openai-codex', reload);

    announce(store, 'openai-codex', 1);
    announce(store, 'openai-codex', 2);
    announce(store, 'openai-codex', 3);
    expect(reload).toHaveBeenCalledTimes(1);

    await act(async () => {
      open[0]();
    });
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2));
    await act(async () => {
      open[1]();
    });
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
