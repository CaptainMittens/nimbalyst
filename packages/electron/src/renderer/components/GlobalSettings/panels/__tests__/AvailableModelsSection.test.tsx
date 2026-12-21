// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { ModelSourceStatus } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import { resetModelEffortLevelsForTests } from '@nimbalyst/runtime/ai/server/effortLevels';

import { AvailableModelsSection } from '../AvailableModelsSection';
import type { Model } from '../../../Settings/SettingsView';
import {
  modelCatalogChangeAtom,
  modelSourceStatusChangeAtom,
} from '../../../../store/atoms/modelCatalogAtoms';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function status(overrides: Partial<ModelSourceStatus> = {}): ModelSourceStatus {
  return {
    provider: 'claude-code',
    state: 'up-to-date',
    origin: 'fresh',
    checking: false,
    checkedAt: Date.now() - 2 * MINUTE,
    refreshedAt: Date.now() - 2 * MINUTE,
    modelCount: 6,
    newModelIds: [],
    stale: false,
    ...overrides,
  };
}

function claudeModel(id: string, name: string, extra: Partial<Model> = {}): Model {
  return { id: `claude-code:${id}`, name, provider: 'claude-code', ...extra };
}

type ClearCacheResult = { success: boolean };

function installApi(initial: ModelSourceStatus[]) {
  let statuses = initial;
  const invoke = vi.fn(async (channel: string) =>
    channel === 'ai:getModelSourceStatuses' ? { success: true, statuses } : undefined,
  );
  const aiClearModelCache = vi.fn<(options?: { provider?: string }) => Promise<ClearCacheResult>>(
    async () => ({ success: true }),
  );
  (window as any).electronAPI = { invoke, aiClearModelCache };
  return {
    invoke,
    aiClearModelCache,
    setStatuses: (next: ModelSourceStatus[]) => {
      statuses = next;
    },
    statusReads: () => invoke.mock.calls.filter(([channel]) => channel === 'ai:getModelSourceStatuses').length,
  };
}

type SectionProps = React.ComponentProps<typeof AvailableModelsSection>;

function sectionProps(overrides: Partial<SectionProps> = {}): SectionProps {
  return {
    provider: 'claude-code',
    models: [claudeModel('sonnet', 'Sonnet 5.5')],
    hiddenModels: [],
    loading: false,
    onVisibilityToggle: vi.fn(),
    onSetAllVisible: vi.fn(),
    onSetVisibilityForModels: vi.fn(),
    onRemoveModel: vi.fn(),
    onChecked: vi.fn(async () => {}),
    ...overrides,
  };
}

function renderSection(overrides: Partial<SectionProps> = {}) {
  const store = createStore();
  const props = sectionProps(overrides);
  const view = render(
    <Provider store={store}>
      <AvailableModelsSection {...props} />
    </Provider>,
  );
  return { store, props, ...view };
}

const strip = () => screen.getByTestId('model-source-status');
const checkButton = () => screen.getByRole('button', { name: 'Check for models' }) as HTMLButtonElement;

function cleanUpAfterTest() {
  cleanup();
  delete (window as any).electronAPI;
  resetModelEffortLevelsForTests();
  vi.clearAllMocks();
}

describe('AvailableModelsSection: the source strip', () => {
  afterEach(cleanUpAfterTest);

  it('Check for models calls ai:clearModelCache with the provider and shows the checking line until it resolves', async () => {
    const api = installApi([status()]);
    let finishCheck!: () => void;
    api.aiClearModelCache.mockImplementation(
      () =>
        new Promise<ClearCacheResult>((resolve) => {
          finishCheck = () => {
            api.setStatuses([status({ modelCount: 7 })]);
            resolve({ success: true });
          };
        }),
    );
    renderSection();
    await waitFor(() => expect(strip().textContent).toContain('Up to date · 6 models from Claude Code'));
    expect(strip().textContent).toContain('checked 2 mins ago');

    fireEvent.click(checkButton());

    expect(api.aiClearModelCache).toHaveBeenCalledTimes(1);
    expect(api.aiClearModelCache).toHaveBeenCalledWith({ provider: 'claude-code' });
    await waitFor(() => expect(strip().textContent).toContain('Asking Claude Code for its models'));
    expect(checkButton().disabled).toBe(true);

    await act(async () => {
      finishCheck();
    });
    await waitFor(() => expect(strip().textContent).toContain('Up to date · 7 models from Claude Code'));
    expect(strip().textContent).not.toContain('Asking Claude Code');
    expect(checkButton().disabled).toBe(false);
  });

  it('a provider with no status shows the built-in line and a button that checks that provider', async () => {
    const api = installApi([]);
    renderSection({ provider: 'openai-codex' });

    await waitFor(() => expect(strip().textContent).toContain('Built-in list.'));
    expect(strip().textContent).toContain('has not asked OpenAI Codex for its models yet');
    const readsBeforeClick = api.statusReads();

    fireEvent.click(checkButton());

    expect(api.aiClearModelCache).toHaveBeenCalledWith({ provider: 'openai-codex' });
    await waitFor(() => expect(api.statusReads()).toBeGreaterThan(readsBeforeClick));
    await waitFor(() => expect(checkButton().disabled).toBe(false));
  });

  it('the section reloads on a catalog change for its provider', async () => {
    const api = installApi([status()]);
    const { store } = renderSection();
    await waitFor(() => expect(strip().textContent).toContain('6 models from Claude Code'));
    const readsBefore = api.statusReads();

    api.setStatuses([status({ modelCount: 7 })]);
    act(() => {
      store.set(modelCatalogChangeAtom, { version: 1, provider: 'claude-code' });
    });

    await waitFor(() => expect(strip().textContent).toContain('7 models from Claude Code'));
    expect(api.statusReads()).toBe(readsBefore + 1);
  });

  it('follows a status-only change: a check that main started and then ended', async () => {
    const api = installApi([status({ checking: true })]);
    const { store } = renderSection();
    await waitFor(() => expect(strip().textContent).toContain('Asking Claude Code for its models'));
    expect(checkButton().disabled).toBe(true);

    api.setStatuses([status({ checking: false, checkedAt: Date.now() })]);
    act(() => {
      store.set(modelSourceStatusChangeAtom, { version: 1, provider: 'claude-code' });
    });

    await waitFor(() => expect(strip().textContent).toContain('Up to date · 6 models from Claude Code · checked just now'));
    expect(strip().textContent).not.toContain('Asking Claude Code');
  });

  const savedAt = new Date(2026, 11, 18, 10).getTime();
  const savedOn = new Date(savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  it.each([
    [
      'new-models',
      { state: 'new-models' as const, modelCount: 7, newModelIds: ['claude-code:mythos'] },
      'New models found · 7 models from Claude Code · checked 2 mins ago',
      null,
    ],
    [
      'saved-list',
      { state: 'saved-list' as const, origin: 'saved' as const, checkedAt: null, refreshedAt: Date.now() - 3 * DAY },
      'Saved list · 6 models from Claude Code · last confirmed 3 days ago',
      null,
    ],
    [
      'built-in',
      { state: 'built-in' as const, origin: 'built-in' as const, checkedAt: null, refreshedAt: null, modelCount: 0 },
      'Built-in list. Nimbalyst has not asked Claude Code for its models yet.',
      null,
    ],
    [
      'needs-sign-in',
      { state: 'needs-sign-in' as const, origin: 'built-in' as const, refreshedAt: null, modelCount: 0 },
      'Sign in to see your models. Claude Code lists models only for a signed-in account. Showing the built-in list.',
      null,
    ],
    [
      'cannot-reach',
      { state: 'cannot-reach' as const, origin: 'saved' as const, refreshedAt: savedAt, message: 'The CLI did not answer within 10 seconds.' },
      `Could not reach Claude Code. Showing the list saved on ${savedOn}.`,
      'The CLI did not answer within 10 seconds.',
    ],
    [
      'check-failed',
      { state: 'check-failed' as const, origin: 'saved' as const, refreshedAt: savedAt, message: 'not authenticated' },
      `The check failed. Showing the list saved on ${savedOn}.`,
      'not authenticated',
    ],
  ])('shows its own line for the %s state, with the cause when the check failed', async (_state, overrides, line, cause) => {
    installApi([status(overrides)]);
    renderSection();

    await waitFor(() => expect(strip().textContent).toContain(line));
    if (cause) expect(strip().textContent).toContain(cause);
    expect(strip().textContent).not.toContain('Up to date');
  });
});

// A provider with no detection source reads its list cold on a click, and main announces
// nothing for a cold read. So the page reads its rows again itself, through `onChecked`.
describe('AvailableModelsSection: after Check for models', () => {
  afterEach(cleanUpAfterTest);

  const mythos = claudeModel('mythos', 'Mythos', { isNew: true });
  const sonnet = claudeModel('sonnet', 'Sonnet 5.5');

  it('shows a model that the check added, with the new-model banner, although main announced nothing', async () => {
    const api = installApi([status()]);
    api.aiClearModelCache.mockImplementation(async () => {
      api.setStatuses([status({ state: 'new-models', modelCount: 2, newModelIds: [mythos.id] })]);
      return { success: true };
    });
    // The page answers `onChecked` by reading its rows again. Here the rows now include Mythos.
    function Harness() {
      const [models, setModels] = useState<Model[]>([sonnet]);
      return (
        <AvailableModelsSection
          {...sectionProps({
            models,
            onChecked: async () => {
              setModels([mythos, sonnet]);
            },
          })}
        />
      );
    }
    render(
      <Provider store={createStore()}>
        <Harness />
      </Provider>,
    );
    await waitFor(() => expect(strip().textContent).toContain('Up to date · 6 models from Claude Code'));
    expect(screen.queryByRole('checkbox', { name: /Mythos/ })).toBeNull();

    fireEvent.click(checkButton());

    await waitFor(() =>
      expect(screen.getByTestId('new-models-banner-claude-code').textContent).toContain('1 new model: Mythos.'),
    );
    expect((screen.getByRole('checkbox', { name: /Mythos/ }) as HTMLInputElement).checked).toBe(true);
  });

  it('keeps the checking line up until the rows are read again, then reads the statuses once more and ends the line', async () => {
    const api = installApi([status()]);
    let finishRows!: () => void;
    const onChecked = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRows = resolve;
        }),
    );
    renderSection({ onChecked });
    await waitFor(() => expect(strip().textContent).toContain('Up to date · 6 models from Claude Code'));
    const readsBeforeClick = api.statusReads();

    fireEvent.click(checkButton());

    // The check call has answered. The rows are still being read.
    await waitFor(() => expect(onChecked).toHaveBeenCalledTimes(1));
    expect(strip().textContent).toContain('Asking Claude Code for its models');
    expect(checkButton().disabled).toBe(true);
    expect(api.statusReads()).toBe(readsBeforeClick);

    await act(async () => {
      finishRows();
    });

    await waitFor(() => expect(strip().textContent).not.toContain('Asking Claude Code'));
    expect(api.statusReads()).toBe(readsBeforeClick + 1);
    expect(checkButton().disabled).toBe(false);
  });

  it.each([
    ['main does not answer the check', 'check'],
    ['the rows cannot be read again', 'rows'],
  ])('ends the checking line and reads the statuses again when %s', async (_case, failing) => {
    const api = installApi([status()]);
    if (failing === 'check') api.aiClearModelCache.mockRejectedValueOnce(new Error('main did not answer'));
    const onChecked = vi.fn(async () => {
      if (failing === 'rows') throw new Error('the rows cannot be read');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderSection({ onChecked });
      await waitFor(() => expect(strip().textContent).toContain('Up to date · 6 models from Claude Code'));
      const readsBeforeClick = api.statusReads();

      fireEvent.click(checkButton());

      await waitFor(() => expect(api.statusReads()).toBe(readsBeforeClick + 1));
      await waitFor(() => expect(checkButton().disabled).toBe(false));
      expect(strip().textContent).not.toContain('Asking Claude Code');
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe('AvailableModelsSection: the new-model banner', () => {
  afterEach(cleanUpAfterTest);

  const mythos = claudeModel('mythos', 'Mythos', { isNew: true });
  const opus52 = claudeModel('opus-5-2', 'Opus 5.2', { isNew: true });
  const sonnet = claudeModel('sonnet', 'Sonnet 5.5');
  const newStatus = (ids: string[]) => status({ state: 'new-models', newModelIds: ids });
  const banner = () => screen.queryByTestId('new-models-banner-claude-code');

  it('Hide it adds the new ids to hiddenModels in one call, and the banner goes away', async () => {
    installApi([newStatus([mythos.id, opus52.id])]);
    const calls: Array<[string[], boolean]> = [];
    function Harness() {
      const [hidden, setHidden] = useState<string[]>([]);
      return (
        <AvailableModelsSection
          {...sectionProps({
            models: [mythos, opus52, sonnet],
            hiddenModels: hidden,
            onSetVisibilityForModels: (ids, visible) => {
              calls.push([ids, visible]);
              setHidden((prev) => (visible ? prev.filter((id) => !ids.includes(id)) : [...new Set([...prev, ...ids])]));
            },
          })}
        />
      );
    }
    render(
      <Provider store={createStore()}>
        <Harness />
      </Provider>,
    );
    await waitFor(() => expect(banner()?.textContent).toContain('2 new models: Mythos, Opus 5.2. They are now in the session picker.'));

    fireEvent.click(screen.getByRole('button', { name: 'Hide them' }));

    expect(calls).toEqual([[[mythos.id, opus52.id], false]]);
    await waitFor(() => expect(banner()).toBeNull());
    expect((screen.getByRole('checkbox', { name: /Mythos/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: /Sonnet 5.5/ }) as HTMLInputElement).checked).toBe(true);
  });

  it('names a single new model with the singular wording and a Hide it button', async () => {
    installApi([newStatus([mythos.id])]);
    const { props } = renderSection({ models: [mythos, sonnet] });

    await waitFor(() => expect(banner()?.textContent).toContain('1 new model: Mythos. It is now in the session picker.'));
    fireEvent.click(screen.getByRole('button', { name: 'Hide it' }));
    expect(props.onSetVisibilityForModels).toHaveBeenCalledTimes(1);
    expect(props.onSetVisibilityForModels).toHaveBeenCalledWith([mythos.id], false);
  });

  it('leaves out a new model the user already hid, since it is not in the picker', async () => {
    installApi([newStatus([mythos.id, opus52.id])]);
    renderSection({ models: [mythos, opus52, sonnet], hiddenModels: [opus52.id] });

    await waitFor(() => expect(banner()?.textContent).toContain('1 new model: Mythos.'));
    expect(banner()?.textContent).not.toContain('Opus 5.2');
  });

  it('Got it hides the banner for this run, and a model that is new later brings it back', async () => {
    const api = installApi([newStatus([mythos.id])]);
    const { props, store, unmount } = renderSection({ models: [mythos, sonnet] });
    await waitFor(() => expect(banner()).not.toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(banner()).toBeNull();
    expect(props.onSetVisibilityForModels).not.toHaveBeenCalled();

    // The same new model does not bring the banner back when the status reloads.
    api.setStatuses([status({ state: 'new-models', newModelIds: [mythos.id], modelCount: 7 })]);
    act(() => {
      store.set(modelSourceStatusChangeAtom, { version: 1, provider: 'claude-code' });
    });
    await waitFor(() => expect(strip().textContent).toContain('7 models from Claude Code'));
    expect(banner()).toBeNull();

    // Leaving the page and coming back in the same run keeps it hidden.
    unmount();
    const remount = () =>
      render(
        <Provider store={store}>
          <AvailableModelsSection {...props} models={[mythos, opus52, sonnet]} />
        </Provider>,
      );
    remount();
    await screen.findByTestId('model-source-status');
    expect(banner()).toBeNull();
    cleanup();

    // A second new model is news again. The banner names only that one, because
    // the user already said "Got it" for the first.
    api.setStatuses([newStatus([mythos.id, opus52.id])]);
    remount();
    await waitFor(() => expect(banner()?.textContent).toContain('1 new model: Opus 5.2.'));
    expect(banner()?.textContent).not.toContain('Mythos');
  });
});

describe('AvailableModelsSection: rows and filter', () => {
  afterEach(cleanUpAfterTest);

  it('Remove on a No longer offered row hands that id to onRemoveModel, and only that row has the button', async () => {
    installApi([status()]);
    const gone = claudeModel('opus-5', 'Opus 5', { unavailable: true });
    const { props } = renderSection({ models: [claudeModel('sonnet', 'Sonnet 5.5'), gone] });

    const goneRow = (await screen.findByRole('checkbox', { name: /^Opus 5/ })).closest('.model-row') as HTMLElement;
    expect(goneRow.textContent).toContain('No longer offered');
    expect(goneRow.textContent).toContain('Claude Code no longer lists this model.');
    const sonnetRow = screen.getByRole('checkbox', { name: /Sonnet 5.5/ }).closest('.model-row') as HTMLElement;
    expect(sonnetRow.textContent).not.toContain('No longer offered');
    expect(screen.getAllByRole('button', { name: /^Remove/ })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /^Remove/ }));
    expect(props.onRemoveModel).toHaveBeenCalledTimes(1);
    expect(props.onRemoveModel).toHaveBeenCalledWith('claude-code:opus-5');
  });

  it('shows the New pill, the id without its provider prefix, the effort range and 1M context from the row', async () => {
    installApi([status()]);
    renderSection({
      models: [
        claudeModel('mythos', 'Mythos', {
          isNew: true,
          contextWindow: 1_000_000,
          effortLevels: ['low', 'medium', 'high', 'max'],
        }),
        claudeModel('haiku', 'Haiku 5.5', { contextWindow: 200_000 }),
      ],
    });

    const mythosRow = (await screen.findByRole('checkbox', { name: /Mythos/ })).closest('.model-row') as HTMLElement;
    expect(mythosRow.textContent).toContain('New');
    expect(mythosRow.textContent).toContain('mythos · effort low to max · 1M context');
    const haikuRow = screen.getByRole('checkbox', { name: /Haiku 5.5/ }).closest('.model-row') as HTMLElement;
    expect(haikuRow.textContent).not.toContain('New');
    expect(haikuRow.textContent).not.toContain('1M context');
  });

  it('the filter narrows the rows, Hide all then acts on the rows that match, and with no filter it hides everything', async () => {
    installApi([status()]);
    const { props } = renderSection({
      models: [claudeModel('sonnet', 'Sonnet 5.5'), claudeModel('opus', 'Opus 5.5'), claudeModel('haiku', 'Haiku 5.5')],
    });
    await screen.findByRole('checkbox', { name: /Sonnet 5.5/ });

    fireEvent.change(screen.getByPlaceholderText('Filter models'), { target: { value: 'son' } });
    expect(screen.queryByRole('checkbox', { name: /Opus 5.5/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Hide all' }));
    expect(props.onSetVisibilityForModels).toHaveBeenCalledWith(['claude-code:sonnet'], false);
    expect(props.onSetAllVisible).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText('Filter models'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hide all' }));
    expect(props.onSetAllVisible).toHaveBeenCalledWith(false);
  });
});
