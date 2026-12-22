// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { ModelSourceStatus } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import { ModelSelector } from '../ModelSelector';
import { SettingsSidebar } from '../../Settings/SettingsSidebar';
import { OpenCodeModelsSection } from '../../GlobalSettings/panels/OpenCodeModelsSection';
import { AIInputControls } from '../AIInputControls';
import { isOpenModelPickerShortcut } from '../AIInput';
import { advancedSettingsAtom, availableModelsAtom, setAIProviderSettingsAtom } from '../../../store/atoms/appSettings';
import { settingAtom } from '../../../store/atoms/settingAtomFamily';
import { modelCatalogChangeAtom, modelSourceStatusChangeAtom } from '../../../store/atoms/modelCatalogAtoms';
import { store } from '@nimbalyst/runtime/store';
import { sessionStoreAtom } from '../../../store/atoms/sessions';
import { initSessionListListeners } from '../../../store/listeners/sessionListListeners';

vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: () => null,
}));

vi.mock('@nimbalyst/runtime/ui/icons/ProviderIcons', async (importOriginal) => ({
  ...await importOriginal<typeof import('@nimbalyst/runtime/ui/icons/ProviderIcons')>(),
  getProviderIcon: () => null,
}));

vi.mock('@nimbalyst/runtime/ai/server/types', async (importOriginal) => ({
  ...await importOriginal<typeof import('@nimbalyst/runtime/ai/server/types')>(),
  isAgentProvider: () => false,
  shouldBlockStartedSessionProviderSwitch: () => false,
}));

vi.mock('../../../help', () => ({
  HelpTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../ContextUsageDisplay', () => ({ ContextUsageDisplay: () => null }));

afterEach(() => cleanup());

// The picker reads the model source statuses when it mounts. A test that does not
// care about them answers with none.
const noStatuses = () => Promise.resolve({ success: true, statuses: [] });

function renderModelSelector(ui: React.ReactElement, showDirectChatProviders = false, testStore = createStore()) {
  testStore.set(advancedSettingsAtom, {
    ...testStore.get(advancedSettingsAtom),
    showDirectChatProviders,
  });
  const rendered = render(<Provider store={testStore}>{ui}</Provider>);
  return {
    ...rendered,
    rerender: (nextUi: React.ReactElement) => rendered.rerender(
      <Provider store={testStore}>{nextUi}</Provider>,
    ),
  };
}

it('keeps Codex speed per session, follows other windows, and hides it on unsupported models', async () => {
  const aiGetModels = vi.fn().mockResolvedValue({ success: true, grouped: {
    'openai-codex': [
      { id: 'openai-codex:a', provider: 'openai-codex', name: 'A', supportsCodexFast: true },
      { id: 'openai-codex:b', provider: 'openai-codex', name: 'B' },
    ],
  } });
  let broadcast!: (sessionId: string, updates: Record<string, unknown>) => void;
  const on = (channel: string, handler: typeof broadcast) => {
    if (channel === 'sessions:session-updated') broadcast = handler;
    return () => {};
  };
  const invoke = vi.fn(async (channel: string, id: string, updates: Record<string, unknown>) => {
    if (channel === 'sessions:update-session-metadata') broadcast(id, updates);
    return { success: true };
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels, on, invoke } });
  const dispose = initSessionListListeners();
  const picker = (sessionId: string, model = 'a') => (
    <ModelSelector sessionId={sessionId} currentModel={`openai-codex:${model}`} onModelChange={() => {}} />
  );
  const label = 'Codex speed for this session';
  const speed = () => screen.getByLabelText<HTMLSelectElement>(label);
  for (const id of ['one', 'two']) {
    store.set(sessionStoreAtom(id), {
      id, provider: 'openai-codex', messages: [], createdAt: 1, updatedAt: 1, metadata: { tags: ['work'] },
    });
  }
  try {
    const view = renderModelSelector(picker('one'), true, store);
    await screen.findByLabelText(label);
    expect(speed().value).toBe('');
    fireEvent.change(speed(), { target: { value: 'priority' } });
    await waitFor(() => expect(speed().value).toBe('priority'));
    expect(invoke).toHaveBeenCalledWith('sessions:update-session-metadata', 'one', { codexServiceTier: 'priority' });
    view.rerender(picker('two'));
    expect(speed().value).toBe('');
    act(() => broadcast('two', { codexServiceTier: 'default' }));
    expect(speed().value).toBe('default');
    // A hidden model is absent from the picker but the full catalog may
    // still apply its saved speed. Only resetting to Config is safe here.
    view.rerender(picker('two', 'hidden'));
    expect(speed().selectedOptions[0].textContent).toBe('Standard (saved)');
    expect(Array.from(speed().options).filter(option => !option.disabled).map(option => option.value)).toEqual(['']);
    view.rerender(picker('one', 'b'));
    expect(screen.queryByLabelText(label)).toBeNull();
    view.rerender(picker('one'));
    expect(speed().value).toBe('priority');
    invoke.mockResolvedValueOnce({ success: false });
    fireEvent.change(speed(), { target: { value: 'default' } });
    await screen.findByRole('alert');
    expect(speed().value).toBe('priority');
    fireEvent.change(speed(), { target: { value: '' } });
    await waitFor(() => expect(speed().value).toBe(''));
    expect(store.get(sessionStoreAtom('one'))?.metadata).toEqual({ tags: ['work'], codexServiceTier: null });
    expect(store.get(sessionStoreAtom('two'))?.metadata?.codexServiceTier).toBe('default');
    view.rerender(picker('one', 'hidden'));
    expect(screen.queryByLabelText(label)).toBeNull();
    act(() => broadcast('one', { codexServiceTier: 'priority' }));
    expect(speed().selectedOptions[0].textContent).toBe('Fast (saved)');
    expect(speed().selectedOptions[0].disabled).toBe(true);
    fireEvent.change(speed(), { target: { value: '' } });
    await waitFor(() => expect(screen.queryByLabelText(label)).toBeNull());
    expect(invoke).toHaveBeenLastCalledWith('sessions:update-session-metadata', 'one', { codexServiceTier: null });
  } finally {
    dispose();
    cleanup();
    for (const id of ['one', 'two']) store.set(sessionStoreAtom(id), null);
  }
});

describe('AI model picker keyboard controls', () => {
  it('recognizes Cmd/Ctrl+Shift+M as the model-picker shortcut', () => {
    expect(isOpenModelPickerShortcut({ key: 'm', metaKey: true, ctrlKey: false, shiftKey: true })).toBe(true);
    expect(isOpenModelPickerShortcut({ key: 'M', metaKey: false, ctrlKey: true, shiftKey: true })).toBe(true);
    expect(isOpenModelPickerShortcut({ key: 'm', metaKey: true, ctrlKey: false, shiftKey: false })).toBe(false);
  });

  it('preloads the catalog before the picker opens', async () => {
    const aiGetModels = vi.fn().mockResolvedValue({
      success: true,
      grouped: {
        claude: [{ id: 'claude:haiku', name: 'Haiku', provider: 'claude' }],
      },
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { aiGetModels, invoke: noStatuses },
    });

    renderModelSelector(
      <ModelSelector currentModel="claude:haiku" onModelChange={() => {}} />,
      true,
    );

    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('model-picker'));
    expect(await screen.findByRole('button', { name: 'Haiku' })).toBeTruthy();
    expect(screen.queryByText('Loading models...')).toBeNull();
  });

  // Endpoint changes are broadcast to every window as a settings change; a
  // mounted picker must reload rather than keep a stale endpoint list (#1568).
  it('reloads the catalog when the OpenAI-compatible endpoint list changes', async () => {
    const aiGetModels = vi.fn().mockResolvedValue({ success: true, grouped: {} });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels, invoke: noStatuses } });
    const testStore = createStore();
    render(
      <Provider store={testStore}>
        <ModelSelector currentModel="claude:haiku" onModelChange={() => {}} />
      </Provider>,
    );
    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(1));

    await act(async () => {
      await testStore.set(settingAtom('ai.openAICompatible.endpoints'), [
        { id: 'ep_1', name: 'Local', baseUrl: 'http://127.0.0.1:8000', manualModelIds: [] },
      ]);
    });

    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(2));
  });

  it('opens from the input shortcut, then changes models with ArrowDown and Enter', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        invoke: noStatuses,
        aiGetModels: vi.fn().mockResolvedValue({
          success: true,
          grouped: {
            claude: [
              { id: 'claude:haiku', name: 'Haiku', provider: 'claude' },
              { id: 'claude:sonnet', name: 'Sonnet', provider: 'claude' },
            ],
          },
        }),
      },
    });
    const onModelChange = vi.fn();
    const aiInput = document.createElement('textarea');
    document.body.appendChild(aiInput);
    const view = renderModelSelector(
      <ModelSelector
        currentModel="claude:haiku"
        onModelChange={onModelChange}
        openRequest={0}
        onKeyboardDismiss={() => aiInput.focus()}
      />,
      true,
    );

    view.rerender(
      <ModelSelector
        currentModel="claude:haiku"
        onModelChange={onModelChange}
        openRequest={1}
        onKeyboardDismiss={() => aiInput.focus()}
      />
    );

    const haiku = await screen.findByRole('button', { name: 'Haiku' });
    await waitFor(() => expect(document.activeElement).toBe(haiku));

    fireEvent.keyDown(haiku, { key: 'ArrowDown' });
    const sonnet = screen.getByRole('button', { name: 'Sonnet' });
    expect(document.activeElement).toBe(sonnet);

    fireEvent.keyDown(sonnet, { key: 'Enter' });
    expect(onModelChange).toHaveBeenCalledWith('claude:sonnet');

    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    view.rerender(
      <ModelSelector
        currentModel="claude:sonnet"
        onModelChange={onModelChange}
        openRequest={2}
        onKeyboardDismiss={() => aiInput.focus()}
      />
    );

    const reopenedSonnet = await screen.findByRole('button', { name: 'Sonnet' });
    await waitFor(() => expect(document.activeElement).toBe(reopenedSonnet));
    fireEvent.keyDown(reopenedSonnet, { key: 'ArrowUp' });
    const reopenedHaiku = screen.getByRole('button', { name: 'Haiku' });
    expect(document.activeElement).toBe(reopenedHaiku);

    fireEvent.keyDown(reopenedHaiku, { key: 'Escape' });
    expect(document.activeElement).toBe(aiInput);
    expect(screen.queryByRole('menu')).toBeNull();
    aiInput.remove();
  });

  it('captures focus while the model list is still loading', async () => {
    let resolveModels!: (value: unknown) => void;
    const modelsPromise = new Promise(resolve => {
      resolveModels = resolve;
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        invoke: noStatuses,
        aiGetModels: vi.fn().mockReturnValue(modelsPromise),
      },
    });
    const aiInput = document.createElement('textarea');
    document.body.appendChild(aiInput);
    const view = renderModelSelector(
      <ModelSelector
        currentModel="claude:haiku"
        onModelChange={() => {}}
        openRequest={0}
        onKeyboardDismiss={() => aiInput.focus()}
      />,
      true,
    );

    view.rerender(
      <ModelSelector
        currentModel="claude:haiku"
        onModelChange={() => {}}
        openRequest={1}
        onKeyboardDismiss={() => aiInput.focus()}
      />
    );

    const menu = await screen.findByRole('menu');
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(document.activeElement).toBe(aiInput);
    expect(screen.queryByRole('menu')).toBeNull();

    await act(async () => {
      resolveModels({ success: false });
      await modelsPromise;
    });
    aiInput.remove();
  });

  it('focuses models by typing ahead against names and model IDs', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        invoke: noStatuses,
        aiGetModels: vi.fn().mockResolvedValue({
          success: true,
          grouped: {
            agents: [
              { id: 'agents:fable', name: 'Fable', provider: 'agents' },
              { id: 'agents:gpt-5.6-sol', name: 'GPT-5.6', provider: 'agents' },
              { id: 'agents:haiku', name: 'Haiku', provider: 'agents' },
            ],
          },
        }),
      },
    });
    const onModelChange = vi.fn();
    const view = renderModelSelector(
      <ModelSelector currentModel="agents:haiku" onModelChange={onModelChange} openRequest={0} />,
    );

    view.rerender(
      <ModelSelector currentModel="agents:haiku" onModelChange={onModelChange} openRequest={1} />,
    );

    const haiku = await screen.findByRole('button', { name: 'Haiku' });
    const fable = screen.getByRole('button', { name: 'Fable' });
    await waitFor(() => expect(document.activeElement).toBe(haiku));

    fireEvent.keyDown(haiku, { key: 'f' });
    fireEvent.keyDown(fable, { key: 'a' });
    fireEvent.keyDown(fable, { key: 'b' });
    expect(document.activeElement).toBe(fable);

    fireEvent.keyDown(fable, { key: 'Enter' });
    expect(onModelChange).toHaveBeenCalledWith('agents:fable');

    view.rerender(
      <ModelSelector currentModel="agents:fable" onModelChange={onModelChange} openRequest={2} />,
    );

    const reopenedFable = await screen.findByRole('button', { name: 'Fable' });
    const sol = screen.getByRole('button', { name: 'GPT-5.6' });
    await waitFor(() => expect(document.activeElement).toBe(reopenedFable));

    vi.useFakeTimers();
    try {
      fireEvent.keyDown(reopenedFable, { key: 'x' });
      act(() => vi.advanceTimersByTime(701));

      fireEvent.keyDown(reopenedFable, { key: 's' });
      fireEvent.keyDown(sol, { key: 'o' });
      fireEvent.keyDown(sol, { key: 'l' });
      expect(document.activeElement).toBe(sol);

      fireEvent.keyDown(sol, { key: 'Enter' });
      expect(onModelChange).toHaveBeenCalledWith('agents:gpt-5.6-sol');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AI model picker provider visibility', () => {
  const groupedModels = {
    opencode: [{ id: 'opencode:kimi', name: 'Kimi', provider: 'opencode' }],
    claude: [{ id: 'claude:haiku', name: 'Haiku', provider: 'claude' }],
    openai: [{ id: 'openai:gpt-5', name: 'GPT-5', provider: 'openai' }],
    lmstudio: [{ id: 'lmstudio:local', name: 'Local Model', provider: 'lmstudio' }],
  };

  function mockModels() {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        invoke: noStatuses,
        aiGetModels: vi.fn().mockResolvedValue({ success: true, grouped: groupedModels }),
      },
    });
  }

  it('hides unconfigured direct chat providers by default', async () => {
    mockModels();
    renderModelSelector(
      <ModelSelector currentModel="opencode:kimi" currentProvider="opencode" onModelChange={() => {}} />,
    );

    fireEvent.click(screen.getByTestId('model-picker'));

    expect(await screen.findByRole('button', { name: 'Kimi' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Haiku' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'GPT-5' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Local Model' })).toBeNull();
  });

  it('reveals direct chat providers when the advanced toggle is on', async () => {
    mockModels();
    renderModelSelector(
      <ModelSelector currentModel="opencode:kimi" currentProvider="opencode" onModelChange={() => {}} />,
      true,
    );

    fireEvent.click(screen.getByTestId('model-picker'));

    expect(await screen.findByRole('button', { name: 'Haiku' })).toBeTruthy();
    screen.getByRole('button', { name: 'GPT-5' });
    screen.getByRole('button', { name: 'Local Model' });
  });

  it('keeps the current direct provider reachable for a started session', async () => {
    mockModels();
    renderModelSelector(
      <ModelSelector
        currentModel="claude:haiku"
        currentProvider="claude"
        sessionHasMessages
        onModelChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId('model-picker'));

    expect(await screen.findByRole('button', { name: 'Haiku' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'GPT-5' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Local Model' })).toBeNull();
  });
});


describe('AI input menu handoff', () => {
  function setup({ showEffort = true, disabledEffort = false, actions = true } = {}) {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        aiGetModels: vi.fn().mockResolvedValue({ success: true, grouped: {
          agents: [{ id: 'agents:example', name: 'Example', provider: 'agents' }],
        } }),
        invoke: vi.fn().mockResolvedValue({
          actions: actions ? [
            { id: 'review', label: 'Review', body: 'Review the changes' },
            { id: 'tests', label: 'Write tests', body: 'Write regression tests' },
            { id: 'types', label: 'Write types', body: 'Write type definitions' },
          ] : [],
          fileExists: actions,
        }),
      },
    });
    const onModelChange = vi.fn();
    const onLevelChange = vi.fn();
    const onInsert = vi.fn();
    function Harness() {
      const input = React.useRef<HTMLTextAreaElement>(null);
      const [request, setRequest] = React.useState(0);
      return <>
        <textarea aria-label="Prompt" ref={input} onKeyDown={event => {
          if (isOpenModelPickerShortcut(event)) {
            event.preventDefault();
            setRequest(value => value + 1);
          }
        }} />
        <AIInputControls currentModel="agents:example" onModelChange={onModelChange}
          showEffortLevel={showEffort} effortLevel="high" onEffortLevelChange={onLevelChange}
          reasoningControlsDisabled={disabledEffort} workspacePath="/menu-test"
          modelPickerOpenRequest={request} focusInput={() => input.current?.focus()}
          onActionInsert={onInsert} />
      </>;
    }
    renderModelSelector(<Harness />);
    const input = screen.getByRole('textbox', { name: 'Prompt' });
    input.focus();
    fireEvent.keyDown(input, { key: 'M', metaKey: true, shiftKey: true });
    return { input, onModelChange, onLevelChange, onInsert };
  }

  it('hands focus between portaled menus without selecting, and restores the prompt on Escape', async () => {
    const { input, onModelChange, onLevelChange, onInsert } = setup();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Example' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'High' })));
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Medium' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('action-prompts-dropdown-panel')));
    expect(onModelChange).not.toHaveBeenCalled();
    expect(onLevelChange).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'High' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Example' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('action-prompts-dropdown-panel')));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await act(async () => {});
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each([{ showEffort: false }, { disabledEffort: true }])('skips unavailable effort and allows action selection: %j', async options => {
    const { onInsert } = setup(options);
    await screen.findByRole('button', { name: 'Example' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('action-prompts-dropdown-panel')));
    await screen.findByTestId('action-prompt-item-review');
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Enter' }); });
    expect(onInsert).toHaveBeenCalledWith('Review the changes', { effort: undefined, model: undefined });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('can leave an empty Actions menu using Tab or Escape', async () => {
    const { input } = setup({ actions: false });
    await screen.findByRole('button', { name: 'Example' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('action-prompts-dropdown-panel')));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Example' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'High' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await act(async () => {});
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('selects actions by word typeahead, ignoring modifiers and resetting across menu handoffs', async () => {
    const { onInsert } = setup();
    await screen.findByRole('button', { name: 'Example' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    const panel = await screen.findByTestId('action-prompts-dropdown-panel');
    await screen.findByTestId('action-prompt-item-types');
    fireEvent.keyDown(panel, { key: 'x', ctrlKey: true });
    fireEvent.keyDown(panel, { key: 'x', isComposing: true });
    for (const key of 'ty') fireEvent.keyDown(panel, { key });
    expect(onInsert).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(panel, { key: 'Enter' }); });
    expect(onInsert).toHaveBeenLastCalledWith('Write type definitions', { effort: undefined, model: undefined });

    fireEvent.click(screen.getByTestId('action-prompts-dropdown'));
    fireEvent.keyDown(screen.getByTestId('action-prompts-dropdown-panel'), { key: 'r' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    const reopenedPanel = screen.getByTestId('action-prompts-dropdown-panel');
    for (const key of 'te') fireEvent.keyDown(reopenedPanel, { key });
    await act(async () => { fireEvent.keyDown(reopenedPanel, { key: 'Enter' }); });
    expect(onInsert).toHaveBeenLastCalledWith('Write regression tests', { effort: undefined, model: undefined });
  });
});

// #1895: a mounted picker must show what main would answer when the menu
// opens, and re-read when main announces a provider's catalog changed.
describe('model picker catalog freshness (#1895)', () => {
  const catalog = (name: string) => ({
    success: true,
    grouped: { 'antigravity-gemini-agent': [{ id: `antigravity-gemini-agent:${name}`, name, provider: 'antigravity-gemini-agent' }] },
  });

  const settings = (scope: 'application' | 'account' | 'project' = 'application', workspacePath?: string) => (
    <SettingsSidebar
      selectedCategory="notifications"
      onSelectCategory={vi.fn()}
      scope={scope}
      workspacePath={workspacePath}
      showDirectChatProviders={false}
    />
  );

  it('scans from Application settings without a project and skips project-specific discovery', async () => {
    const aiGetModels = vi.fn().mockResolvedValue({ ...catalog('Existing'), providers: { opencode: { enabled: true } } });
    const aiGetAllModels = vi.fn().mockResolvedValue(catalog('Existing'));
    const openCodeModelCatalogRefresh = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: { aiGetModels, aiGetAllModels, openCodeModelCatalogRefresh },
    });
    const view = renderModelSelector(settings('account'));
    const scan = () => screen.queryByRole('button', { name: 'Detect & Add AI Models' });
    expect(scan()).toBeNull();
    view.rerender(settings('project', '/project'));
    expect(scan()).toBeNull();
    view.rerender(settings());
    expect(aiGetModels).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Detect & Add AI Models' }));
    await screen.findByText('No new models · 1 available');
    expect(openCodeModelCatalogRefresh).not.toHaveBeenCalled();
    expect(aiGetAllModels).toHaveBeenCalledTimes(1);
  });

  it('counts new Settings models even when the chat allow-list stays unchanged', async () => {
    const first = { provider: 'claude', id: 'claude:claude-mythos-a', name: 'Mythos A' };
    const second = { provider: 'claude', id: 'claude:claude-mythos-b', name: 'Mythos B' };
    const testStore = createStore();
    testStore.set(setAIProviderSettingsAtom, { availableModels: { claude: [first] } });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: {
        aiGetModels: async () => ({ success: true, grouped: { claude: [first] } }),
        aiGetAllModels: async () => ({ success: true, grouped: { claude: [first, second] } }),
      },
    });
    renderModelSelector(settings(), true, testStore);
    fireEvent.click(screen.getByRole('button', { name: 'Detect & Add AI Models' }));
    await screen.findByText('Added 1 model · 1 available in chat');
    expect(testStore.get(availableModelsAtom).claude).toEqual([first, second]);
  });

  it('reports a context update and refreshes the same selected model in chat', async () => {
    const id = 'claude-code:custom/claude-mythos-5-2';
    const row = (name: string, contextWindow: number) => ({
      success: true, grouped: { 'claude-code': [{ id, name, contextWindow, provider: 'claude-code' }] },
    });
    const before = row('Mythos 5.2', 200_000);
    const after = row('Mythos 5.2 (1M)', 1_000_000);
    const aiGetModels = vi.fn().mockResolvedValue(before);
    const aiGetAllModels = vi.fn(async () => {
      aiGetModels.mockResolvedValue(after);
      return after;
    });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels, aiGetAllModels } });
    const onModelChange = vi.fn();
    renderModelSelector(<>
      {settings()}
      <ModelSelector currentModel={id} onModelChange={onModelChange} />
    </>, true, createStore());
    await waitFor(() => expect(screen.getByTestId('model-picker').textContent).toContain('Mythos 5.2'));
    fireEvent.click(screen.getByRole('button', { name: 'Detect & Add AI Models' }));
    await screen.findByText('Updated 1 context window · 1 available');
    await waitFor(() => expect(screen.getByTestId('model-picker').textContent).toContain('Mythos 5.2 (1M)'));
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it('requests live discovery and identifies providers that fell back to cached results', async () => {
    const aiGetAllModels = vi.fn().mockResolvedValue({
      ...catalog('Existing'), scanWarnings: ['Claude Agent', 'Codex'],
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: { aiGetModels: vi.fn().mockResolvedValue(catalog('Existing')), aiGetAllModels },
    });
    renderModelSelector(settings('application', '/project'));
    fireEvent.click(screen.getByRole('button', { name: 'Detect & Add AI Models' }));
    await waitFor(() => expect(aiGetAllModels).toHaveBeenCalledWith({ discover: true }));
    await screen.findByText(/Claude Agent, Codex/);
    expect(screen.getByRole('status').textContent).not.toContain('No new models');
  });

  it('updates Settings and the mounted picker without switching the session or exposing hidden choices in chat', async () => {
    const before = catalog('Original');
    const after = catalog('New model');
    const aiGetModels = vi.fn().mockResolvedValue(before);
    const testStore = createStore();
    const aiGetAllModels = vi.fn(async () => {
      aiGetModels.mockResolvedValue(after);
      return { success: true, grouped: { ...after.grouped, lmstudio: [{ id: 'lmstudio:hidden' }] } };
    });
    const openCodeModelCatalogRefresh = vi.fn();
    const onModelChange = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: { aiGetModels, aiGetAllModels, openCodeModelCatalogRefresh },
    });
    renderModelSelector(<>
      {settings('application', '/project')}
      <ModelSelector currentModel="antigravity-gemini-agent:Original" onModelChange={onModelChange} />
    </>, true, testStore);
    fireEvent.click(screen.getByTestId('model-picker'));
    await screen.findByRole('button', { name: 'Original' });
    fireEvent.click(screen.getByRole('button', { name: 'Detect & Add AI Models' }));
    await screen.findByText('Added 1 model · 1 available');
    expect(aiGetAllModels).toHaveBeenCalledTimes(1);
    expect(testStore.get(availableModelsAtom).lmstudio).toEqual([{ id: 'lmstudio:hidden' }]);
    expect(openCodeModelCatalogRefresh).not.toHaveBeenCalled();
    await screen.findByRole('button', { name: 'New model' });
    expect(screen.queryByRole('button', { name: 'Original' })).toBeNull();
    expect(onModelChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Detect & Add AI Models' }));
    await screen.findByText('No new models · 1 available in chat');
  });

  it('counts distinct models across providers after OpenCode discovery, excluding aliases and unavailable rows', async () => {
    const aiGetModels = vi.fn().mockResolvedValueOnce({
      success: true, providers: { opencode: { enabled: true } }, grouped: { lmstudio: [{ id: 'shared' }] },
    }).mockResolvedValue({
      success: true,
      grouped: {
        lmstudio: [{ id: 'shared' }],
        opencode: [
          { id: 'shared' }, { id: 'v2' }, { id: 'v2' },
          { id: 'latest', resolvedModelId: 'v2' }, { id: 'offline', unavailable: true },
        ],
      },
    });
    const aiGetAllModels = vi.fn().mockResolvedValue(catalog('Existing'));
    const openCodeModelCatalogGet = vi.fn().mockResolvedValue({
      success: true, catalog: { cacheStatus: 'ready', refreshedAt: 1, models: [] },
    });
    const openCodeModelCatalogRefresh = vi.fn(async () => {
      const next = { success: true, catalog: {
        cacheStatus: 'ready', refreshedAt: 2, models: [{ id: 'opencode:v2', name: 'Version 2', provider: 'opencode' }],
      } };
      openCodeModelCatalogGet.mockResolvedValue(next);
      return next;
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: { aiGetModels, aiGetAllModels, openCodeModelCatalogRefresh, openCodeModelCatalogGet },
    });
    renderModelSelector(<>
      {settings('application', '/project')}
      <OpenCodeModelsSection
        workspacePath="/project" selectedModelId="" hiddenModels={[]}
        onSelectModel={vi.fn()} onVisibilityToggle={vi.fn()} onSetVisibilityForModels={vi.fn()}
      />
    </>);
    await waitFor(() => expect(openCodeModelCatalogGet).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Detect & Add AI Models' }));
    await screen.findByText('Added 2 models · 3 available');
    await screen.findByRole('checkbox', { name: /Version 2/ });
    expect(openCodeModelCatalogRefresh).toHaveBeenCalledBefore(aiGetAllModels);
  });

  it('only starts project discovery on request and continues when OpenCode fails', async () => {
    const aiGetModels = vi.fn().mockResolvedValue({ ...catalog('Existing'), providers: { opencode: { enabled: true } } });
    const aiGetAllModels = vi.fn().mockResolvedValue(catalog('Existing'));
    let finish!: (value: unknown) => void;
    const openCodeModelCatalogRefresh = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: { aiGetModels, aiGetAllModels, openCodeModelCatalogRefresh },
    });
    renderModelSelector(settings('application', '/project'));
    expect(aiGetModels).not.toHaveBeenCalled();
    const button = screen.getByRole('button', { name: 'Detect & Add AI Models' });
    fireEvent.click(button);
    await waitFor(() => expect(openCodeModelCatalogRefresh).toHaveBeenCalledWith({ workspacePath: '/project' }));
    fireEvent.click(button);
    expect(openCodeModelCatalogRefresh).toHaveBeenCalledTimes(1);
    finish({ success: false, error: 'Not connected' });
    await screen.findByText(/OpenCode could not refresh/);
    expect(aiGetAllModels).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toContain('1 available');
  });

  it('allows retry after a failed scan and explains an empty catalog', async () => {
    const aiGetModels = vi.fn().mockRejectedValueOnce(new Error('IPC unavailable'))
      .mockResolvedValue({ success: true, grouped: {} });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: { aiGetModels, aiGetAllModels: vi.fn().mockResolvedValue({ success: true, grouped: {} }) },
    });
    renderModelSelector(settings('application', '/project'));
    const button = screen.getByRole('button', { name: 'Detect & Add AI Models' });
    fireEvent.click(button);
    await screen.findByText(/Could not detect models/);
    fireEvent.click(button);
    await screen.findByText(/No models found/);
    expect(screen.queryByText(/Could not detect models/)).toBeNull();
  });

  it('re-reads the catalog when the menu opens', async () => {
    const aiGetModels = vi.fn().mockResolvedValue(catalog('Gemini Flash (Antigravity CLI)'));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels, invoke: noStatuses } });

    renderModelSelector(<ModelSelector currentModel="antigravity-gemini-agent:agy/gemini-flash" onModelChange={() => {}} />, true);
    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(1));
    expect(aiGetModels.mock.calls[0]).toEqual([]);

    fireEvent.click(screen.getByTestId('model-picker'));
    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(2));
    // The re-read keeps the list on screen rather than a loading row.
    expect(screen.queryByText('Loading models...')).toBeNull();
  });

  it('updates an open menu in place once when main announces a catalog change', async () => {
    const aiGetModels = vi.fn().mockResolvedValue(catalog('Gemini Flash (Antigravity CLI)'));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels, invoke: noStatuses } });
    const testStore = createStore();

    renderModelSelector(<ModelSelector currentModel="antigravity-gemini-agent:agy/gemini-flash" onModelChange={() => {}} />, true, testStore);
    fireEvent.click(screen.getByTestId('model-picker'));
    await screen.findByRole('button', { name: 'Gemini Flash (Antigravity CLI)' });
    const callsBefore = aiGetModels.mock.calls.length;

    aiGetModels.mockResolvedValue(catalog('Gemini 4 Carbon'));
    act(() => {
      testStore.set(modelCatalogChangeAtom, { version: 1, provider: 'antigravity-gemini-agent' });
    });

    expect(await screen.findByRole('button', { name: 'Gemini 4 Carbon' })).toBeTruthy();
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(aiGetModels.mock.calls.length).toBe(callsBefore + 1);
  });

  it('keeps the highlighted option when an open menu refreshes', async () => {
    const two = {
      success: true,
      grouped: { 'antigravity-gemini-agent': [
        { id: 'antigravity-gemini-agent:agy/gemini-flash', name: 'Gemini Flash', provider: 'antigravity-gemini-agent' },
        { id: 'antigravity-gemini-agent:gemini-4-neon', name: 'Gemini 4 Neon', provider: 'antigravity-gemini-agent' },
      ] },
    };
    const aiGetModels = vi.fn().mockResolvedValue(two);
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels, invoke: noStatuses } });
    const testStore = createStore();

    renderModelSelector(<ModelSelector currentModel="antigravity-gemini-agent:agy/gemini-flash" onModelChange={() => {}} />, true, testStore);
    fireEvent.click(screen.getByTestId('model-picker'));
    const flash = await screen.findByRole('button', { name: 'Gemini Flash' });
    await waitFor(() => expect(document.activeElement).toBe(flash));
    fireEvent.keyDown(flash, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Gemini 4 Neon' }));

    aiGetModels.mockResolvedValue({
      success: true,
      grouped: { 'antigravity-gemini-agent': [
        ...two.grouped['antigravity-gemini-agent'],
        { id: 'antigravity-gemini-agent:gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'antigravity-gemini-agent' },
      ] },
    });
    act(() => {
      testStore.set(modelCatalogChangeAtom, { version: 1, provider: 'antigravity-gemini-agent' });
    });
    await screen.findByRole('button', { name: 'Gemini 4 Carbon' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Gemini 4 Neon' }));
  });
});

// What model detection adds to the picker: the New tag, models that the tool no
// longer lists, the Saved list badge, a row for a check in progress, the search
// box and the Check now footer. Main answers with the rows (`aiGetModels`) and with
// the status of each source (`ai:getModelSourceStatuses`).
describe('model picker model detection', () => {
  const NOW = Date.now();

  function sourceStatus(provider: string, overrides: Partial<ModelSourceStatus> = {}): ModelSourceStatus {
    return {
      provider,
      state: 'up-to-date',
      origin: 'fresh',
      checking: false,
      checkedAt: NOW,
      refreshedAt: NOW,
      modelCount: 2,
      newModelIds: [],
      stale: false,
      ...overrides,
    };
  }

  const row = (provider: string, id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id: `${provider}:${id}`,
    name,
    provider,
    ...extra,
  });
  type Row = ReturnType<typeof row>;

  function installDetectionApi(initial: {
    grouped: Record<string, Row[]>;
    statuses?: ModelSourceStatus[];
    providers?: Record<string, { enabled: boolean }>;
  }) {
    const state = { grouped: initial.grouped, statuses: initial.statuses ?? [] };
    // A read that starts while a gate is set waits for it. Each gate holds one read.
    const gates: { rows?: Promise<void>; statuses?: Promise<void> } = {};
    const aiGetModels = vi.fn(async () => {
      const gate = gates.rows;
      gates.rows = undefined;
      await gate;
      return { success: true, grouped: state.grouped, providers: initial.providers };
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel !== 'ai:getModelSourceStatuses') return { success: true };
      const gate = gates.statuses;
      gates.statuses = undefined;
      await gate;
      return { success: true, statuses: state.statuses };
    });
    const aiClearModelCache = vi.fn<() => Promise<{ success: boolean }>>(async () => ({ success: true }));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { aiGetModels, invoke, aiClearModelCache },
    });
    const callsTo = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel);
    return {
      state,
      gates,
      aiGetModels,
      aiClearModelCache,
      statusReads: () => callsTo('ai:getModelSourceStatuses').length,
      pickedCalls: () => callsTo('ai:markModelPicked'),
    };
  }

  async function openPicker(ui: React.ReactElement, options: { directChat?: boolean; store?: ReturnType<typeof createStore> } = {}) {
    const view = renderModelSelector(ui, options.directChat ?? false, options.store);
    fireEvent.click(screen.getByTestId('model-picker'));
    await waitFor(() => expect(screen.queryByText('Loading models...')).toBeNull());
    return view;
  }

  const optionNames = () =>
    Array.from(document.querySelectorAll('.model-selector-option')).map(option => option.getAttribute('data-model-name'));
  const optionFor = (id: string) =>
    document.querySelector<HTMLButtonElement>(`.model-selector-option[data-model-id="${id}"]`)!;
  const searchBox = () => screen.getByTestId('model-picker-search') as HTMLInputElement;
  const checkNowButton = () => screen.getByTestId('model-picker-check-now');

  it('search filters the rows by name and by id, in the order that main sends, and drops a provider with no match', async () => {
    // Main sends the rows in an order of its own. The picker keeps it, filtered or not.
    installDetectionApi({
      grouped: {
        'openai-codex': [
          row('openai-codex', 'beta-3', 'Borealis'),
          row('openai-codex', 'alpha-7', 'Atlas'),
          row('openai-codex', 'gamma-9', 'Cobalt'),
        ],
        'antigravity-gemini-agent': [row('antigravity-gemini-agent', 'agy/flash', 'Gemini Flash')],
      },
    });
    await openPicker(<ModelSelector currentModel="openai-codex:alpha-7" onModelChange={() => {}} />);
    const search = (text: string) => fireEvent.change(searchBox(), { target: { value: text } });
    expect(optionNames()).toEqual(['Borealis', 'Atlas', 'Cobalt', 'Gemini Flash']);

    search('boreal'); // matches a name only
    expect(optionNames()).toEqual(['Borealis']);
    search('gamma'); // matches an id only
    expect(optionNames()).toEqual(['Cobalt']);
    search('a'); // matches every row: they keep the order of the list
    expect(optionNames()).toEqual(['Borealis', 'Atlas', 'Cobalt', 'Gemini Flash']);
    search('  FLASH '); // case and the spaces at the ends do not matter
    expect(optionNames()).toEqual(['Gemini Flash']);
    expect(screen.queryByTestId('model-picker-provider-openai-codex')).toBeNull();

    search('no-such-model');
    expect(optionNames()).toEqual([]);
    expect(screen.getByTestId('model-picker-no-match').textContent).toBe('No models match that search');
    // The footer stays, so the user can still ask for a check.
    expect(checkNowButton().textContent).toBe('Check now');

    search('');
    expect(optionNames()).toEqual(['Borealis', 'Atlas', 'Cobalt', 'Gemini Flash']);
    expect(screen.queryByTestId('model-picker-no-match')).toBeNull();
  });

  it('keeps the keyboard moves: typing in the box is not typeahead, a refresh keeps the text and the focus, and closing clears the text', async () => {
    const atlas = row('openai-codex', 'atlas', 'Atlas');
    const sirius = row('openai-codex', 'sirius', 'Sirius');
    const api = installDetectionApi({ grouped: { 'openai-codex': [atlas, sirius] } });
    const store = createStore();
    await openPicker(<ModelSelector currentModel="openai-codex:atlas" onModelChange={() => {}} />, { store });
    // Focus still starts on the current row.
    await waitFor(() => expect(document.activeElement).toBe(optionFor('openai-codex:atlas')));

    // ArrowUp on the first row moves up to the box.
    fireEvent.keyDown(optionFor('openai-codex:atlas'), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(searchBox());
    // A letter typed in the box must not jump to a row, as it does from a row.
    fireEvent.keyDown(searchBox(), { key: 's' });
    expect(document.activeElement).toBe(searchBox());
    fireEvent.change(searchBox(), { target: { value: 'siri' } });
    expect(optionNames()).toEqual(['Sirius']);

    // The list refreshes while the user types: the text and the focus stay.
    api.state.grouped = { 'openai-codex': [atlas, sirius, row('openai-codex', 'sirius-2', 'Sirius 2')] };
    act(() => {
      store.set(modelCatalogChangeAtom, { version: 1, provider: 'openai-codex' });
    });
    await waitFor(() => expect(optionNames()).toEqual(['Sirius', 'Sirius 2']));
    expect(document.activeElement).toBe(searchBox());
    expect(searchBox().value).toBe('siri');

    // ArrowDown goes from the box to the first row that is left.
    fireEvent.keyDown(searchBox(), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(optionFor('openai-codex:sirius'));

    // Closing the menu clears the text, so the next open shows every row.
    fireEvent.keyDown(optionFor('openai-codex:sirius'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(screen.getByTestId('model-picker'));
    await waitFor(() => expect(optionNames()).toEqual(['Atlas', 'Sirius', 'Sirius 2']));
    expect(searchBox().value).toBe('');
  });

  const newRowPicks: Array<[string, string, string, (option: HTMLElement) => void]> = [
    ['an agent row, clicked', 'openai-codex', 'openai-codex:nova', option => fireEvent.click(option)],
    ['an agent row, with Enter', 'openai-codex', 'openai-codex:nova', option => fireEvent.keyDown(option, { key: 'Enter' })],
    ['a chat model row, clicked', 'claude', 'claude:nova', option => fireEvent.click(option)],
  ];
  it.each(newRowPicks)('a New row shows the tag, and picking it (%s) calls ai:markModelPicked', async (_label, provider, id, pick) => {
    const api = installDetectionApi({
      grouped: {
        'openai-codex': [row('openai-codex', 'nova', 'Nova', { isNew: true }), row('openai-codex', 'orion', 'Orion')],
        claude: [row('claude', 'nova', 'Chat Nova', { isNew: true }), row('claude', 'orion', 'Chat Orion')],
      },
    });
    const onModelChange = vi.fn();
    await openPicker(<ModelSelector currentModel="openai-codex:orion" onModelChange={onModelChange} />, { directChat: true });

    const tag = within(optionFor(id)).queryByText('New');
    expect(tag?.textContent).toBe('New');
    expect(within(optionFor(`${provider}:orion`)).queryByText('New')).toBeNull();

    pick(optionFor(id));
    expect(onModelChange).toHaveBeenCalledWith(id);
    expect(api.pickedCalls()).toEqual([['ai:markModelPicked', provider, id]]);
  });

  it('picking a row without the New tag makes no ai:markModelPicked call', async () => {
    const api = installDetectionApi({
      grouped: { 'openai-codex': [row('openai-codex', 'nova', 'Nova', { isNew: true }), row('openai-codex', 'orion', 'Orion')] },
    });
    const onModelChange = vi.fn();
    await openPicker(<ModelSelector currentModel="openai-codex:nova" onModelChange={onModelChange} />);

    fireEvent.click(optionFor('openai-codex:orion'));
    expect(onModelChange).toHaveBeenCalledWith('openai-codex:orion');
    expect(api.pickedCalls()).toEqual([]);
  });

  it('keeps a model that the tool no longer lists, marks it, and still lets the user pick it', async () => {
    const api = installDetectionApi({
      grouped: {
        'openai-codex': [row('openai-codex', 'orion', 'Orion'), row('openai-codex', 'retired', 'Retired Model', { unavailable: true })],
        // For OpenCode, unavailable means that the provider of the model is not connected.
        opencode: [row('opencode', 'kimi', 'Kimi', { unavailable: true }), row('opencode', 'glm', 'GLM')],
      },
    });
    const onModelChange = vi.fn();
    await openPicker(<ModelSelector currentModel="openai-codex:retired" onModelChange={onModelChange} />);

    expect(within(optionFor('openai-codex:retired')).queryByText('No longer offered')?.textContent).toBe('No longer offered');
    expect(within(optionFor('openai-codex:orion')).queryByText('No longer offered')).toBeNull();
    const kimi = within(optionFor('opencode:kimi'));
    expect(kimi.queryByText('provider not connected')?.textContent).toBe('provider not connected');
    expect(kimi.queryByText('No longer offered')).toBeNull();
    expect(within(optionFor('opencode:glm')).queryByText('provider not connected')).toBeNull();

    // The row is not blocked: a turn on a model that the tool no longer lists can still work, and the pill says why the row is marked.
    fireEvent.click(optionFor('openai-codex:retired'));
    expect(onModelChange).toHaveBeenCalledWith('openai-codex:retired');
    expect(api.pickedCalls()).toEqual([]);
  });

  it('a provider with a failed check and a saved list shows Saved list, with the cause and the saved date', async () => {
    const savedAt = Date.UTC(2026, 11, 12, 12);
    const savedOn = new Date(savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    installDetectionApi({
      grouped: {
        'openai-codex': [row('openai-codex', 'orion', 'Orion')],
        'antigravity-gemini-agent': [row('antigravity-gemini-agent', 'agy/flash', 'Gemini Flash')],
        claude: [row('claude', 'orion', 'Chat Orion')],
        'cursor-agent': [row('cursor-agent', 'auto', 'Cursor Auto')],
        'grok-build': [row('grok-build', 'grok-4', 'Grok 4')],
        opencode: [row('opencode', 'glm', 'GLM')],
      },
      statuses: [
        sourceStatus('openai-codex', { state: 'cannot-reach', origin: 'saved', refreshedAt: savedAt, message: 'Cannot reach the API' }),
        sourceStatus('antigravity-gemini-agent', {
          state: 'needs-sign-in',
          origin: 'saved',
          refreshedAt: savedAt,
          message: 'Sign in to Antigravity to see its models',
        }),
        sourceStatus('claude', { state: 'check-failed', origin: 'saved', refreshedAt: savedAt, message: 'The API key was rejected' }),
        // A failure with no saved list falls back to the built-in rows: nothing to flag.
        sourceStatus('cursor-agent', {
          state: 'check-failed',
          origin: 'built-in',
          refreshedAt: null,
          modelCount: 0,
          message: 'The cursor command was not found',
        }),
        // A saved list that no failure put there is not flagged.
        sourceStatus('grok-build', { state: 'saved-list', origin: 'saved', refreshedAt: savedAt, stale: true }),
        sourceStatus('opencode'),
      ],
    });
    await openPicker(<ModelSelector currentModel="openai-codex:orion" onModelChange={() => {}} />, { directChat: true });

    const codex = await screen.findByTestId('model-picker-saved-list-openai-codex');
    expect(codex.textContent).toBe('Saved list');
    expect(codex.getAttribute('title')).toContain('Cannot reach the API');
    expect(codex.getAttribute('title')).toContain(savedOn);
    expect(screen.getByTestId('model-picker-saved-list-antigravity-gemini-agent').getAttribute('title'))
      .toContain('Sign in to Antigravity to see its models');
    // A chat model provider gets the badge in its own section too.
    expect(screen.getByTestId('model-picker-saved-list-claude').getAttribute('title')).toContain('The API key was rejected');
    for (const provider of ['cursor-agent', 'grok-build', 'opencode']) {
      expect(screen.queryByTestId(`model-picker-saved-list-${provider}`)).toBeNull();
    }
  });

  it('shows Checking for models… under an enabled provider that has no rows yet, until its check ends', async () => {
    const waiting = { state: 'built-in', origin: 'built-in', refreshedAt: null, modelCount: 0 } as const;
    const api = installDetectionApi({
      grouped: { 'openai-codex': [row('openai-codex', 'orion', 'Orion')] },
      providers: { 'openai-codex': { enabled: true }, 'cursor-agent': { enabled: true }, 'grok-build': { enabled: false } },
      statuses: [
        sourceStatus('openai-codex', { checking: true }),
        sourceStatus('cursor-agent', { checking: true, ...waiting }),
        sourceStatus('grok-build', { checking: true, ...waiting }),
      ],
    });
    const store = createStore();
    await openPicker(<ModelSelector currentModel="openai-codex:orion" onModelChange={() => {}} />, { store });

    const checking = await screen.findByTestId('model-picker-checking-cursor-agent');
    expect(checking.textContent).toBe('Checking for models…');
    // It sits under the header of its own provider ...
    const group = checking.closest('.model-selector-provider-group')!;
    expect(group.querySelector('[data-testid="model-picker-provider-cursor-agent"]')).not.toBeNull();
    // ... and not under a provider that has rows, or one that is off.
    expect(screen.queryByTestId('model-picker-checking-openai-codex')).toBeNull();
    expect(screen.queryByTestId('model-picker-checking-grok-build')).toBeNull();
    expect(screen.queryByTestId('model-picker-provider-grok-build')).toBeNull();
    // The footer waits while any check runs, even one that the app started.
    expect(checkNowButton().textContent).toBe('Checking…');

    // The check ends with a list, and main announces it.
    api.state.grouped = { ...api.state.grouped, 'cursor-agent': [row('cursor-agent', 'auto', 'Cursor Auto')] };
    api.state.statuses = [sourceStatus('openai-codex'), sourceStatus('cursor-agent'), sourceStatus('grok-build', waiting)];
    act(() => {
      store.set(modelCatalogChangeAtom, { version: 1, provider: 'cursor-agent' });
      store.set(modelSourceStatusChangeAtom, { version: 1, provider: 'cursor-agent' });
    });
    await waitFor(() => expect(optionNames()).toEqual(['Orion', 'Cursor Auto']));
    expect(screen.queryByTestId('model-picker-checking-cursor-agent')).toBeNull();
    await waitFor(() => expect(checkNowButton().textContent).toBe('Check now'));
  });

  it('Check now calls ai:clearModelCache with no provider, and shows Checking… until the check and both re-reads end', async () => {
    const api = installDetectionApi({
      grouped: { 'openai-codex': [row('openai-codex', 'orion', 'Orion')] },
      statuses: [sourceStatus('openai-codex')],
    });
    let finishCheck!: () => void;
    api.aiClearModelCache.mockImplementation(
      () => new Promise<{ success: boolean }>(resolve => {
        finishCheck = () => resolve({ success: true });
      }),
    );
    await openPicker(<ModelSelector currentModel="openai-codex:orion" onModelChange={() => {}} />);
    expect(checkNowButton().textContent).toBe('Check now');
    expect(checkNowButton().getAttribute('aria-disabled')).toBe('false');

    fireEvent.click(checkNowButton());
    // No provider: main checks every enabled source.
    expect(api.aiClearModelCache.mock.calls).toEqual([[]]);
    expect(checkNowButton().textContent).toBe('Checking…');
    expect(checkNowButton().getAttribute('aria-disabled')).toBe('true');
    // A second click while the check runs is ignored.
    fireEvent.click(checkNowButton());
    expect(api.aiClearModelCache).toHaveBeenCalledTimes(1);

    // The check ends. The rows and the statuses are read again, and the footer waits for both.
    let finishRows!: () => void;
    let finishStatuses!: () => void;
    api.gates.rows = new Promise<void>(resolve => {
      finishRows = resolve;
    });
    api.gates.statuses = new Promise<void>(resolve => {
      finishStatuses = resolve;
    });
    await act(async () => finishCheck());
    expect(checkNowButton().textContent).toBe('Checking…');
    await act(async () => finishRows());
    expect(checkNowButton().textContent).toBe('Checking…');
    await act(async () => finishStatuses());
    expect(checkNowButton().textContent).toBe('Check now');
    expect(checkNowButton().getAttribute('aria-disabled')).toBe('false');
  });

  it('after Check now, a model that the check added shows in the open picker with no catalog-change announcement', async () => {
    const flash = row('antigravity-gemini-agent', 'agy/flash', 'Gemini Flash');
    const carbon = row('antigravity-gemini-agent', 'carbon', 'Gemini 4 Carbon');
    const api = installDetectionApi({
      grouped: { 'antigravity-gemini-agent': [flash] },
      statuses: [sourceStatus('antigravity-gemini-agent')],
    });
    // The check ends with a longer list. A cold registry read announces nothing,
    // so neither atom that main moves is touched in this test.
    api.aiClearModelCache.mockImplementation(async () => {
      api.state.grouped = { 'antigravity-gemini-agent': [flash, carbon] };
      api.state.statuses = [sourceStatus('antigravity-gemini-agent', { state: 'new-models', newModelIds: [carbon.id], modelCount: 2 })];
      return { success: true };
    });
    await openPicker(<ModelSelector currentModel="antigravity-gemini-agent:agy/flash" onModelChange={() => {}} />);
    expect(optionNames()).toEqual(['Gemini Flash']);
    const rowReads = api.aiGetModels.mock.calls.length;
    const statusReads = api.statusReads();

    fireEvent.click(checkNowButton());

    await waitFor(() => expect(optionNames()).toEqual(['Gemini Flash', 'Gemini 4 Carbon']));
    await waitFor(() => expect(checkNowButton().textContent).toBe('Check now'));
    // The menu stays open, so the user sees the new row appear.
    expect(screen.queryByRole('menu')).not.toBeNull();
    expect(api.aiGetModels.mock.calls.length).toBe(rowReads + 1);
    expect(api.statusReads()).toBe(statusReads + 1);
  });

  it('Check now still reads the rows and the statuses again when the call fails', async () => {
    const flash = row('antigravity-gemini-agent', 'agy/flash', 'Gemini Flash');
    const retired = row('antigravity-gemini-agent', 'retired', 'Retired Gemini');
    const api = installDetectionApi({
      grouped: { 'antigravity-gemini-agent': [flash, retired] },
      statuses: [sourceStatus('antigravity-gemini-agent')],
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      api.aiClearModelCache.mockImplementation(async () => {
        // The check failed and main now serves the saved list.
        api.state.grouped = { 'antigravity-gemini-agent': [flash] };
        api.state.statuses = [
          sourceStatus('antigravity-gemini-agent', {
            state: 'cannot-reach',
            origin: 'saved',
            message: 'agy did not answer within 10 seconds',
          }),
        ];
        throw new Error('IPC failed');
      });
      await openPicker(<ModelSelector currentModel="antigravity-gemini-agent:agy/flash" onModelChange={() => {}} />);
      expect(optionNames()).toEqual(['Gemini Flash', 'Retired Gemini']);
      expect(screen.queryByTestId('model-picker-saved-list-antigravity-gemini-agent')).toBeNull();

      fireEvent.click(checkNowButton());

      await waitFor(() => expect(optionNames()).toEqual(['Gemini Flash']));
      await screen.findByTestId('model-picker-saved-list-antigravity-gemini-agent');
      await waitFor(() => expect(checkNowButton().textContent).toBe('Check now'));
      expect(logged.mock.calls.some(call => call.some(part => part instanceof Error && part.message === 'IPC failed'))).toBe(true);
    } finally {
      logged.mockRestore();
    }
  });
});
