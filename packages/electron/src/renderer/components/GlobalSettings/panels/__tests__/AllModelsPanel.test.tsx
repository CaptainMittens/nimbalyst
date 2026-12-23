// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { store as appStore } from '@nimbalyst/runtime/store';
import { AI_PROVIDER_TYPES } from '@nimbalyst/runtime/ai/server/types';
import type { ModelSourceStatus } from '@nimbalyst/runtime/ai/server/modelCatalog/types';

import { AllModelsPanel } from '../AllModelsPanel';
import { registerSettingsChangeListener } from '../../../../store/atoms/settingAtomFamily';
import { modelCatalogChangeAtom, modelSourceStatusChangeAtom } from '../../../../store/atoms/modelCatalogAtoms';

const MINUTE = 60_000;

function status(provider: string, overrides: Partial<ModelSourceStatus> = {}): ModelSourceStatus {
  return {
    provider,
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

/** The status of a source that has not answered: the built-in list is in use. */
const builtIn = (provider: string, overrides: Partial<ModelSourceStatus> = {}) =>
  status(provider, { state: 'built-in', origin: 'built-in', modelCount: 0, checkedAt: null, refreshedAt: null, ...overrides });

/** The rows that `ai:getAllModels` returns for a provider. Rows past `count` are "No longer offered". */
function listedRows(provider: string, count: number, unavailable = 0) {
  return Array.from({ length: count + unavailable }, (_, index) => ({
    id: `${provider}:model-${index}`,
    name: `Model ${index}`,
    provider,
    ...(index >= count ? { unavailable: true } : {}),
  }));
}

/** Every built-in provider that `ai:getModels` reports on or off. The deprecated ACP one is never on. */
const OFFERABLE_IDS = AI_PROVIDER_TYPES.filter((id) => id !== 'openai-codex-acp');

/** The reads of the page that a test can hold open. */
type Read = 'statuses' | 'counts' | 'providers';

interface World {
  /** The built-in providers that are on. */
  on: string[];
  /** The extension agents that main lists, by contribution id and label. */
  extensions: Record<string, string>;
  /** The registry status of each extension agent. An agent that is not named here is `registered`. */
  registry: Record<string, string>;
  /** The agents whose manifest holds their models. Every other agent lists its own models. */
  staticAgents: string[];
  statuses: ModelSourceStatus[];
  /** The rows that `ai:getAllModels` returns, by provider. */
  listed: Record<string, ReturnType<typeof listedRows>>;
  /** A read waits while its gate is open. */
  gates: Partial<Record<Read, Promise<void>>>;
  /** The read of the registry fails. */
  failAgentRead: boolean;
}

function installApi(initial: Partial<World> = {}) {
  const world: World = {
    on: ['claude-code'],
    extensions: {},
    registry: {},
    staticAgents: [],
    statuses: [],
    listed: {},
    gates: {},
    failAgentRead: false,
    ...initial,
  };
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'ai:getModelSourceStatuses') {
      await world.gates.statuses;
      return { success: true, statuses: world.statuses };
    }
    if (channel === 'agent-providers:list') {
      if (world.failAgentRead) throw new Error('main did not answer');
      return {
        success: true,
        data: Object.entries(world.extensions).map(([id, name]) => ({
          id,
          extensionId: `com.example.${id}`,
          name,
          status: world.registry[id] ?? 'registered',
          models: [],
          listsOwnModels: !world.staticAgents.includes(id),
        })),
      };
    }
    return undefined;
  });
  const aiGetModels = vi.fn(async () => {
    await world.gates.providers;
    return {
      success: true,
      models: [],
      grouped: {},
      providers: Object.fromEntries(AI_PROVIDER_TYPES.map((id) => [id, { enabled: world.on.includes(id) }])),
      providerLabels: world.extensions,
      providerIcons: {},
    };
  });
  const aiGetAllModels = vi.fn(async (_options?: { fresh?: boolean }) => {
    await world.gates.counts;
    return { success: true, models: [], grouped: world.listed };
  });
  const aiClearModelCache = vi.fn<(options?: { provider?: string }) => Promise<{ success: boolean }>>(
    async () => ({ success: true }),
  );
  const settingsSet = vi.fn(async () => {});
  (window as any).electronAPI = { invoke, aiGetModels, aiGetAllModels, aiClearModelCache, settingsSet };
  const readsOf = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel).length;
  return {
    world,
    aiGetModels,
    aiGetAllModels,
    aiClearModelCache,
    settingsSet,
    statusReads: () => readsOf('ai:getModelSourceStatuses'),
    agentReads: () => readsOf('agent-providers:list'),
  };
}

/** Keep the next check open until the returned function lets it end. */
function holdCheck(api: ReturnType<typeof installApi>): () => void {
  let finish!: () => void;
  api.aiClearModelCache.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ success: true });
      }),
  );
  return () => finish();
}

function renderPanel(options: { store?: ReturnType<typeof createStore> } = {}) {
  const onNavigateToCategory = vi.fn();
  const store = options.store ?? createStore();
  const view = render(
    <Provider store={store}>
      <AllModelsPanel onNavigateToCategory={onNavigateToCategory} />
    </Provider>,
  );
  return { store, onNavigateToCategory, ...view };
}

/** The page shows its table once the providers, the counts and the statuses have been read. */
const tableReady = () => screen.findByRole('table');
const rowOf = (provider: string) => screen.getByTestId(`all-models-row-${provider}`);
const countOf = (provider: string) => within(rowOf(provider)).getByTestId('all-models-count').textContent;
const checkAllButton = () => screen.getByRole('button', { name: 'Check all now' }) as HTMLButtonElement;
const rowCheckButton = (provider: string) =>
  within(rowOf(provider)).queryByRole('button', { name: /^Check / }) as HTMLButtonElement | null;
const nameButton = (provider: string) =>
  within(rowOf(provider)).getByRole('button', { name: /^(?!Check )/ });

/** The providers in one group, top to bottom. */
function rowIds(group: 'Agents' | 'Chat'): string[] {
  const body = screen.getByRole('rowgroup', { name: group });
  return within(body)
    .queryAllByTestId(/^all-models-row-/)
    .map((row) => row.getAttribute('data-testid')!.replace('all-models-row-', ''));
}

// The settings atom is written by main: the panel sends the new value, and the
// toggle moves when main broadcasts it back. The listener registers once per
// module, so the test file keeps the callback that it got.
let broadcast: (event: { key: string; value: unknown }) => void = () => {};
beforeAll(() => {
  (window as any).electronAPI = {
    onSettingsChanged: (callback: typeof broadcast) => {
      broadcast = callback;
      return () => {};
    },
  };
  registerSettingsChangeListener();
  delete (window as any).electronAPI;
});

afterEach(() => {
  cleanup();
  delete (window as any).electronAPI;
  vi.restoreAllMocks();
});

describe('AllModelsPanel: the setting and the buttons', () => {
  it('the toggle writes autoCheckModels, then follows the value that main broadcasts back', async () => {
    const api = installApi();
    renderPanel({ store: appStore });
    await tableReady();
    const checkbox = () =>
      within(screen.getByTestId('all-models-auto-check')).getByRole('checkbox') as HTMLInputElement;
    expect(checkbox().checked).toBe(true);

    fireEvent.click(checkbox());
    expect(api.settingsSet).toHaveBeenLastCalledWith('ai.autoCheckModels', false);
    act(() => broadcast({ key: 'ai.autoCheckModels', value: false }));
    expect(checkbox().checked).toBe(false);

    fireEvent.click(checkbox());
    expect(api.settingsSet).toHaveBeenLastCalledWith('ai.autoCheckModels', true);
    act(() => broadcast({ key: 'ai.autoCheckModels', value: true }));
    expect(checkbox().checked).toBe(true);
  });

  it('Check all now calls ai:clearModelCache with no provider', async () => {
    const api = installApi({ on: ['claude-code', 'openai-codex'] });
    renderPanel();
    await tableReady();

    fireEvent.click(checkAllButton());

    expect(api.aiClearModelCache.mock.calls).toEqual([[]]);
    await waitFor(() => expect(checkAllButton().disabled).toBe(false));
  });

  it("a row's check button calls ai:clearModelCache with that provider and keeps every check button off until the answer", async () => {
    const api = installApi({
      on: ['claude-code', 'openai-codex'],
      statuses: [status('claude-code'), status('openai-codex')],
    });
    let finish!: () => void;
    api.aiClearModelCache.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ success: true });
        }),
    );
    renderPanel();
    await tableReady();

    fireEvent.click(rowCheckButton('openai-codex')!);

    expect(api.aiClearModelCache.mock.calls).toEqual([[{ provider: 'openai-codex' }]]);
    expect(rowOf('openai-codex').textContent).toContain('Asking OpenAI Codex for its models');
    expect(rowOf('claude-code').textContent).not.toContain('Asking');
    expect(rowCheckButton('openai-codex')!.disabled).toBe(true);
    expect(rowCheckButton('claude-code')!.disabled).toBe(true);
    expect(checkAllButton().disabled).toBe(true);

    await act(async () => {
      finish();
    });
    await waitFor(() => expect(rowCheckButton('openai-codex')!.disabled).toBe(false));
    expect(rowOf('openai-codex').textContent).not.toContain('Asking');
    expect(checkAllButton().disabled).toBe(false);
  });

  it('a source that main is checking now shows it and keeps its own check button off', async () => {
    installApi({
      on: ['claude-code', 'openai-codex'],
      statuses: [status('claude-code', { checking: true }), status('openai-codex')],
    });
    renderPanel();
    await tableReady();

    expect(rowOf('claude-code').textContent).toContain('Asking Claude Code for its models');
    expect(rowCheckButton('claude-code')!.disabled).toBe(true);
    expect(rowCheckButton('openai-codex')!.disabled).toBe(false);
  });

  it('Check all now marks each row that has a check button as asking, and no other row', async () => {
    const api = installApi({
      on: ['claude-code', 'copilot-cli', 'openai'],
      statuses: [status('claude-code'), status('copilot-cli'), status('openai')],
    });
    const finish = holdCheck(api);
    renderPanel();
    await tableReady();

    fireEvent.click(checkAllButton());

    expect(rowOf('claude-code').textContent).toContain('Asking Claude Code for its models');
    expect(rowOf('openai').textContent).toContain('Asking OpenAI for its models');
    // Copilot has no check of its own, so nothing asks it, and its row keeps its status.
    expect(rowOf('copilot-cli').textContent).not.toContain('Asking');
    expect(rowOf('copilot-cli').textContent).toContain('Up to date');

    await act(async () => {
      finish();
    });
    await waitFor(() => expect(checkAllButton().disabled).toBe(false));
    expect(rowOf('claude-code').textContent).not.toContain('Asking');
  });
});

describe('AllModelsPanel: the summary and the rows', () => {
  it('the summary counts the sources that need attention', async () => {
    installApi({
      on: ['claude-code', 'openai-codex', 'opencode', 'grok-build', 'cursor-agent', 'claude'],
      statuses: [
        status('claude-code'),
        builtIn('openai-codex', { state: 'needs-sign-in' }),
        builtIn('opencode', { state: 'cannot-reach', message: 'connect ECONNREFUSED' }),
        builtIn('grok-build', { state: 'check-failed', message: 'The probe timed out' }),
        status('cursor-agent', { state: 'saved-list', origin: 'saved' }),
        // A source that is off, and one that is gone, never count, even with a failure on record.
        builtIn('antigravity-gemini-agent', { state: 'check-failed' }),
        builtIn('gone-agent', { state: 'cannot-reach' }),
      ],
      listed: {
        'claude-code': listedRows('claude-code', 6, 1),
        'openai-codex': listedRows('openai-codex', 9),
        opencode: listedRows('opencode', 3),
        'grok-build': listedRows('grok-build', 5),
        'cursor-agent': listedRows('cursor-agent', 12),
        claude: listedRows('claude', 4),
        lmstudio: listedRows('lmstudio', 2),
      },
    });
    renderPanel();
    await tableReady();

    // The models that a tool no longer lists, and the models of a source that is off, are not "found".
    expect(screen.getByTestId('all-models-summary').textContent).toBe(
      '6 sources · 39 models found · 3 need attention',
    );
  });

  it('builds the rows from the providers that are on and the extension agents, not from the statuses', async () => {
    installApi({
      on: ['claude-code', 'copilot-cli', 'claude'],
      extensions: { 'static-agent': 'Static Agent', 'acme-agent': 'Acme Agent' },
      registry: { 'acme-agent': 'active' },
      statuses: [
        status('claude-code'),
        // Copilot lists its models from session replies, so a status gives it no check button.
        status('copilot-cli'),
        // An extension agent with a source has a status. One with no source has none.
        status('acme-agent'),
        // The user turned this provider off, and removed this extension agent.
        builtIn('grok-build', { state: 'check-failed' }),
        builtIn('removed-agent', { state: 'cannot-reach' }),
      ],
    });
    renderPanel();
    await tableReady();

    expect(rowIds('Agents')).toEqual(['claude-code', 'copilot-cli', 'acme-agent', 'static-agent']);
    expect(rowIds('Chat')).toEqual(['claude']);
    expect(screen.queryByTestId('all-models-row-grok-build')).toBeNull();
    expect(screen.queryByTestId('all-models-row-removed-agent')).toBeNull();

    expect(rowCheckButton('claude-code')).not.toBeNull();
    expect(rowCheckButton('claude')).not.toBeNull();
    expect(rowCheckButton('acme-agent')).not.toBeNull();
    expect(rowCheckButton('copilot-cli')).toBeNull();
    expect(rowCheckButton('static-agent')).toBeNull();
  });

  it('lists each built-in source in its group, and its name opens that provider page', async () => {
    installApi({ on: [...OFFERABLE_IDS], extensions: { 'acme-agent': 'Acme Agent' } });
    const { onNavigateToCategory } = renderPanel();
    await tableReady();

    expect(rowIds('Agents')).toEqual([
      'claude-code',
      'claude-code-cli',
      'openai-codex',
      'opencode',
      'copilot-cli',
      'grok-build',
      'cursor-agent',
      'antigravity-gemini-agent',
      'acme-agent',
    ]);
    expect(rowIds('Chat')).toEqual(['claude', 'openai', 'lmstudio', 'openai-compatible']);

    const opened: Record<string, string> = {};
    for (const provider of [...rowIds('Agents'), ...rowIds('Chat')]) {
      onNavigateToCategory.mockClear();
      fireEvent.click(nameButton(provider));
      expect(onNavigateToCategory).toHaveBeenCalledTimes(1);
      opened[provider] = onNavigateToCategory.mock.calls[0][0];
    }
    // The Claude Code CLI shares the Claude Agent page. An extension agent opens the page of its own id.
    expect(opened).toEqual({
      'claude-code': 'claude-code',
      'claude-code-cli': 'claude-code',
      'openai-codex': 'openai-codex',
      opencode: 'opencode',
      'copilot-cli': 'copilot-cli',
      'grok-build': 'grok-build',
      'cursor-agent': 'cursor-agent',
      'antigravity-gemini-agent': 'antigravity-gemini-agent',
      'acme-agent': 'acme-agent',
      claude: 'claude',
      openai: 'openai',
      lmstudio: 'lmstudio',
      'openai-compatible': 'openai-compatible',
    });
  });

  it('names an extension agent by its label, and says how its list is read', async () => {
    const api = installApi({
      on: [],
      extensions: { 'acme-agent': 'Acme Agent', 'static-agent': 'Static Agent' },
      registry: { 'acme-agent': 'active' },
      statuses: [status('acme-agent')],
    });
    const finish = holdCheck(api);
    renderPanel();
    await tableReady();

    expect(nameButton('acme-agent').textContent).toBe('Acme Agent');
    expect(rowOf('acme-agent').textContent).toContain('Asks the extension');
    expect(rowOf('static-agent').textContent).toContain("Read from the extension's manifest");
    // Nothing asks the manifest, so its row reads as the built-in list. The wording of a
    // running check names the agent by its label, not by its id.
    expect(rowOf('static-agent').textContent).toContain('Built-in list.');
    fireEvent.click(rowCheckButton('acme-agent')!);
    expect(rowOf('acme-agent').textContent).toContain('Asking Acme Agent for its models');

    await act(async () => {
      finish();
    });
    await waitFor(() => expect(checkAllButton().disabled).toBe(false));
  });

  it('an extension agent gets a check button, and an asking mark, only while the registry says that it runs', async () => {
    const api = installApi({
      on: [],
      extensions: { 'acme-agent': 'Acme Agent', 'idle-agent': 'Idle Agent', 'static-agent': 'Static Agent' },
      registry: { 'acme-agent': 'active', 'idle-agent': 'registered', 'static-agent': 'active' },
      statuses: [
        status('acme-agent'),
        // After a restart this agent has the list that main saved. It has not started, so no check reaches it.
        status('idle-agent', { state: 'saved-list', origin: 'saved', checkedAt: null }),
      ],
    });
    const finish = holdCheck(api);
    renderPanel();
    await tableReady();

    expect(rowCheckButton('acme-agent')).not.toBeNull();
    expect(rowCheckButton('idle-agent')).toBeNull();
    expect(rowOf('idle-agent').textContent).toContain('Saved list');
    // An agent that runs but lists no models of its own has no status, so nothing checks it either.
    expect(rowCheckButton('static-agent')).toBeNull();

    fireEvent.click(checkAllButton());

    expect(rowOf('acme-agent').textContent).toContain('Asking Acme Agent for its models');
    expect(rowOf('idle-agent').textContent).not.toContain('Asking');
    expect(rowOf('static-agent').textContent).not.toContain('Asking');

    await act(async () => {
      finish();
    });
    await waitFor(() => expect(checkAllButton().disabled).toBe(false));
  });

  it('says that there is nothing to show when no provider is on', async () => {
    installApi({ on: [] });
    renderPanel();

    await screen.findByText('No providers to show.');
    expect(screen.getByTestId('all-models-summary').textContent).toBe(
      '0 sources · 0 models found · 0 need attention',
    );
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a row in a problem state says why, and which list is in use', async () => {
    installApi({
      on: ['grok-build', 'cursor-agent'],
      statuses: [
        builtIn('grok-build', { state: 'check-failed', message: 'The probe timed out' }),
        status('cursor-agent', { state: 'cannot-reach', origin: 'saved', message: 'connect ECONNREFUSED' }),
      ],
    });
    renderPanel();
    await tableReady();

    const failed = rowOf('grok-build').textContent;
    expect(failed).toContain('The check failed.');
    expect(failed).toContain('The probe timed out');
    expect(failed).toContain('Showing the built-in list.');
    const unreachable = rowOf('cursor-agent').textContent;
    expect(unreachable).toContain('Could not reach Cursor Agent.');
    expect(unreachable).toContain('connect ECONNREFUSED');
    expect(unreachable).toContain('Showing the list saved on');
  });
});

describe('AllModelsPanel: reading the rows again', () => {
  it('gives no check button to an agent that runs with a saved list but reads its models from the manifest', async () => {
    installApi({
      on: [],
      extensions: { 'acme-agent': 'Acme Agent' },
      registry: { 'acme-agent': 'active' },
      staticAgents: ['acme-agent'],
      statuses: [status('acme-agent', { state: 'saved-list', origin: 'saved' })],
    });
    renderPanel();
    await tableReady();

    expect(rowCheckButton('acme-agent')).toBeNull();
    expect(rowOf('acme-agent').textContent).toContain("Read from the extension's manifest");
  });

  it('after Check all now, reads the statuses and the model counts again, and never asks for a fresh read', async () => {
    const api = installApi({
      on: ['claude-code', 'openai-codex'],
      statuses: [status('claude-code'), builtIn('openai-codex', { state: 'cannot-reach' })],
      listed: {
        'claude-code': listedRows('claude-code', 6),
        'openai-codex': listedRows('openai-codex', 3),
      },
    });
    renderPanel();
    await tableReady();
    expect(countOf('openai-codex')).toBe('3');
    const statusReadsBefore = api.statusReads();

    // A cold read of the registry announces nothing, so the page has to ask again.
    api.aiClearModelCache.mockImplementation(async () => {
      api.world.listed['openai-codex'] = listedRows('openai-codex', 9);
      api.world.statuses = [status('claude-code'), status('openai-codex', { modelCount: 9 })];
      return { success: true };
    });
    fireEvent.click(checkAllButton());

    await waitFor(() => expect(countOf('openai-codex')).toBe('9'));
    expect(api.statusReads()).toBeGreaterThan(statusReadsBefore);
    expect(rowOf('openai-codex').textContent).toContain('Up to date');
    await waitFor(() => expect(checkAllButton().disabled).toBe(false));
    // A read with no argument clears every cache of main, and checks every provider again.
    expect(api.aiGetAllModels.mock.calls.length).toBeGreaterThan(1);
    for (const call of api.aiGetAllModels.mock.calls) expect(call).toEqual([{ fresh: false }]);
  });

  // The check is over only when the reads are over, so the page does not offer a new
  // check while it still shows the numbers of the old one.
  it.each([
    ['statuses', 'statuses'],
    ['model counts', 'counts'],
    ['providers', 'providers'],
  ] as const)('keeps the checking state on until the %s have been read again', async (_name, read) => {
    const api = installApi({ on: ['claude-code'], statuses: [status('claude-code')] });
    renderPanel();
    await tableReady();
    const readsOf = {
      statuses: api.statusReads,
      counts: () => api.aiGetAllModels.mock.calls.length,
      providers: () => api.aiGetModels.mock.calls.length,
    }[read];
    const readsBefore = readsOf();

    // Hold the next read of this kind open, and click.
    let release!: () => void;
    api.world.gates[read] = new Promise<void>((resolve) => {
      release = resolve;
    });
    fireEvent.click(checkAllButton());
    await waitFor(() => expect(readsOf()).toBeGreaterThan(readsBefore));
    await act(async () => {});

    // The click and the other reads are over. This read is still open, so the check is not over.
    expect(checkAllButton().disabled).toBe(true);
    expect(rowOf('claude-code').textContent).toContain('Asking Claude Code for its models');

    await act(async () => {
      release();
    });
    await waitFor(() => expect(checkAllButton().disabled).toBe(false));
    expect(rowOf('claude-code').textContent).not.toContain('Asking');
  });

  it('after Check all now, reads which providers are on and which extension agents run, so a new row and a new check button show', async () => {
    const api = installApi({
      on: ['claude-code'],
      extensions: { 'acme-agent': 'Acme Agent' },
      registry: { 'acme-agent': 'registered' },
      statuses: [status('claude-code'), status('acme-agent', { state: 'saved-list', origin: 'saved' })],
    });
    renderPanel();
    await tableReady();
    expect(rowIds('Agents')).toEqual(['claude-code', 'acme-agent']);
    expect(rowCheckButton('acme-agent')).toBeNull();

    // While the page is open, the user signs in to Cursor, and the Acme agent starts.
    api.aiClearModelCache.mockImplementation(async () => {
      api.world.on = ['claude-code', 'cursor-agent'];
      api.world.registry['acme-agent'] = 'active';
      api.world.statuses = [status('claude-code'), status('cursor-agent'), status('acme-agent')];
      return { success: true };
    });
    fireEvent.click(checkAllButton());

    await waitFor(() => expect(rowIds('Agents')).toEqual(['claude-code', 'cursor-agent', 'acme-agent']));
    expect(rowCheckButton('cursor-agent')).not.toBeNull();
    expect(rowCheckButton('acme-agent')).not.toBeNull();
  });

  it.each([
    ['the click fails', 'click'],
    ['the read of the model counts fails', 'counts'],
    ['the read of the providers fails', 'providers'],
    ['the read of the extension agents fails', 'agents'],
  ] as const)('the checking state ends when %s, and what the page shows stays', async (_name, failing) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const api = installApi({
      on: ['claude-code'],
      extensions: { 'acme-agent': 'Acme Agent' },
      registry: { 'acme-agent': 'active' },
      statuses: [status('claude-code'), status('acme-agent')],
      listed: { 'claude-code': listedRows('claude-code', 6) },
    });
    renderPanel();
    await tableReady();
    const before = {
      statuses: api.statusReads(),
      providers: api.aiGetModels.mock.calls.length,
      agents: api.agentReads(),
    };
    if (failing === 'click') api.aiClearModelCache.mockRejectedValue(new Error('main did not answer'));
    else if (failing === 'counts') api.aiGetAllModels.mockRejectedValue(new Error('main did not answer'));
    else if (failing === 'providers') api.aiGetModels.mockRejectedValue(new Error('main did not answer'));
    else api.world.failAgentRead = true;

    fireEvent.click(checkAllButton());

    await waitFor(() => expect(checkAllButton().disabled).toBe(false));
    expect(api.aiClearModelCache).toHaveBeenCalledTimes(1);
    // Every read goes again, whether the check worked or not.
    expect(api.statusReads()).toBeGreaterThan(before.statuses);
    expect(api.aiGetModels.mock.calls.length).toBeGreaterThan(before.providers);
    expect(api.agentReads()).toBeGreaterThan(before.agents);
    // A read that fails leaves the page as it was: the rows, the counts and the check buttons.
    expect(rowIds('Agents')).toEqual(['claude-code', 'acme-agent']);
    expect(rowOf('claude-code').textContent).not.toContain('Asking');
    expect(countOf('claude-code')).toBe('6');
    expect(rowCheckButton('acme-agent')).not.toBeNull();
    expect(errors).toHaveBeenCalled();
  });

  it('gives an agent its check button when the agent starts while the page is open', async () => {
    const api = installApi({
      on: [],
      extensions: { 'acme-agent': 'Acme Agent' },
      registry: { 'acme-agent': 'registered' },
      statuses: [status('acme-agent', { state: 'saved-list', origin: 'saved' })],
    });
    const { store } = renderPanel();
    await tableReady();
    expect(rowCheckButton('acme-agent')).toBeNull();

    api.world.registry['acme-agent'] = 'active';
    act(() => {
      store.set(modelSourceStatusChangeAtom, { version: 1, provider: 'acme-agent' });
    });

    await waitFor(() => expect(rowCheckButton('acme-agent')).not.toBeNull());
  });

  it('reads the model counts again, without a fresh read, when main announces a catalog change', async () => {
    const api = installApi({
      on: ['claude-code'],
      statuses: [status('claude-code')],
      listed: { 'claude-code': listedRows('claude-code', 6) },
    });
    const { store } = renderPanel();
    await tableReady();
    expect(countOf('claude-code')).toBe('6');

    api.world.listed['claude-code'] = listedRows('claude-code', 7);
    act(() => {
      store.set(modelCatalogChangeAtom, { version: 1, provider: 'claude-code' });
    });

    await waitFor(() => expect(countOf('claude-code')).toBe('7'));
    expect(api.aiGetAllModels).toHaveBeenLastCalledWith({ fresh: false });
  });

  it('counts the rows of a provider that ai:getAllModels does not list from its status, and shows no count when there is none', async () => {
    installApi({
      on: ['copilot-cli', 'claude-code'],
      statuses: [status('copilot-cli', { modelCount: 4 }), builtIn('claude-code')],
      listed: {},
    });
    renderPanel();
    await tableReady();

    expect(countOf('copilot-cli')).toBe('4');
    expect(countOf('claude-code')).toBe('—');
  });
});
