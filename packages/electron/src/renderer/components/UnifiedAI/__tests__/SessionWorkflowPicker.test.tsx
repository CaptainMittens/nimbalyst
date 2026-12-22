// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { sessionStoreAtom, sessionWorkflowAtom } from '../../../store/atoms/sessions';
import { initSessionListListeners } from '../../../store/listeners/sessionListListeners';
import { AIInputControls } from '../AIInputControls';
import { SessionWorkflowPicker } from '../SessionWorkflowPicker';
import { viewModeAtom } from '../../../store/atoms/agentMode';
import { windowModeAtom } from '../../../store/atoms/windowMode';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { workflowBuilderRequestAtom } from '../../../store/atoms/commandCenterRequest';
import { sessionListChangeAtom } from '../../../store/atoms/sessionListChange';

function catalog(title?: string) {
  return {
    success: true,
    sessions: [{ id: 'lead', title: 'Lead', workspaceId: '/project' }],
    runSheets: {
      sheets: title ? [{ coordinatorSessionId: 'lead', markdown: '---\nrunSheet: {}\n---\n# ' + title }] : [],
    },
  };
}

it('refreshes an open workflow list on changes, focus and reconciliation, and stops on close', async () => {
  const local = createStore();
  const invoke = vi.fn().mockResolvedValue(catalog());
  vi.stubGlobal('electronAPI', { invoke });
  vi.useFakeTimers();
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    render(<Provider store={local}><SessionWorkflowPicker sessionId="chat" workspacePath="/project" /></Provider>);
    const toggle = () => fireEvent.click(screen.getByRole('button', { name: /^Session workflow/ }));
    toggle();
    await advance(0);
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockResolvedValue(catalog('New sheet'));
    local.set(sessionListChangeAtom, { workspacePath: '/other' });
    await advance(500);
    expect(invoke).toHaveBeenCalledTimes(1);
    local.set(sessionListChangeAtom, { workspacePath: '/project' });
    local.set(sessionListChangeAtom, { sessionId: 'lead' });
    await advance(500);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(screen.getByText('New sheet').textContent).toContain('New sheet');
    invoke.mockResolvedValue(catalog());
    fireEvent.focus(window);
    await advance(500);
    expect(screen.queryByText('New sheet')).toBeNull();
    invoke.mockResolvedValue(catalog('External edit'));
    await advance(30_000);
    expect(screen.getByText('External edit').textContent).toContain('External edit');
    toggle();
    local.set(sessionListChangeAtom, { workspacePath: '/project' });
    fireEvent.focus(window);
    await advance(31_000);
    expect(invoke).toHaveBeenCalledTimes(4);
  } finally {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('coalesces changes during a slow read and resumes when the window becomes visible', async () => {
  const local = createStore();
  let finish!: (result: ReturnType<typeof catalog>) => void;
  const invoke = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(catalog('Latest'));
  vi.stubGlobal('electronAPI', { invoke });
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  try {
    render(
      <Provider store={local}>
        <SessionWorkflowPicker sessionId="chat" workspacePath="/project" />
      </Provider>
    );
    fireEvent.click(screen.getByRole('button', { name: /^Session workflow/ }));
    local.set(sessionListChangeAtom, { sessionId: 'lead' });
    fireEvent.focus(window);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => finish(catalog()));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Latest').textContent).toContain('Latest');
    hidden.mockReturnValue(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(invoke).toHaveBeenCalledTimes(2);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    cleanup();
    hidden.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('keeps the latest resolved title without saving membership or accepting late reads from a closed menu', async () => {
  const local = createStore();
  const membership = { coordinatorSessionId: 'lead', title: 'Original' };
  local.set(sessionStoreAtom('chat'), {
    id: 'chat', provider: 'openai-codex', messages: [], createdAt: 1, updatedAt: 1,
    metadata: { workflowMembership: membership },
  });
  let finish!: (result: ReturnType<typeof catalog>) => void;
  const invoke = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(catalog('Renamed'));
  vi.stubGlobal('electronAPI', { invoke });
  try {
    const picker = (path: string) => (
      <Provider store={local}><SessionWorkflowPicker sessionId="chat" workspacePath={path} /></Provider>
    );
    const view = render(picker('/project'));
    const toggle = () => fireEvent.click(screen.getByRole('button', { name: /^Session workflow/ }));
    toggle();
    toggle();
    toggle();
    await screen.findByRole('button', { name: /Renamed .*Lead/ });
    toggle();
    await act(async () => finish(catalog('Outdated')));
    expect(screen.getByRole('button', { name: /^Session workflow/ }).textContent).toContain('Renamed');
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['sessions:list', 'sessions:list']);
    expect(local.get(sessionWorkflowAtom('chat'))).toEqual(membership);
    view.rerender(picker('/other'));
    expect(screen.getByRole('button', { name: /^Session workflow/ }).textContent).toContain('Original');
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});

it('opens the project workflow builder from an empty picker without changing membership', async () => {
  const pickerStore = createStore();
  pickerStore.set(activeWorkspacePathAtom, '/two');
  const invoke = vi.fn().mockResolvedValue({ success: true, sessions: [], runSheets: { sheets: [] } });
  vi.stubGlobal('electronAPI', { invoke });
  try {
    render(
      <Provider store={pickerStore}>
        <SessionWorkflowPicker sessionId="chat" workspacePath="/two" />
      </Provider>
    );
    fireEvent.click(screen.getByRole('button', { name: /^Session workflow/ }));
    await screen.findByText('No saved workflows in this project.');
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Create workflow…' }));
    expect(pickerStore.get(windowModeAtom)).toBe('agent');
    expect(pickerStore.get(viewModeAtom)).toBe('command-center');
    expect(pickerStore.get(workflowBuilderRequestAtom)).toBe('/two');
    expect(screen.queryByRole('button', { name: 'Create workflow…' })).toBeNull();
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['sessions:list']);
  } finally {
    vi.useRealTimers();
    cleanup();
    vi.unstubAllGlobals();
  }
});

it('loads on demand, joins, switches and leaves for just this session, retaining membership on failure', async () => {
  let notify!: (id: string, updates: Record<string, unknown>) => void;
  const on = (channel: string, listener: typeof notify) => {
    if (channel === 'sessions:session-updated') notify = listener;
    return () => {};
  };
  let reject = false;
  const invoke = vi.fn(async (channel, request) => {
    if (channel === 'action-prompts:list') return { actions: [] };
    if (channel === 'sessions:list') {
      const sessions = ['lead', 'second', 'foreign'].map((id) => ({
        id,
        title: id,
        workspaceId: id === 'foreign' ? '/other' : '/project',
      }));
      return {
        success: true,
        sessions,
        runSheets: {
          sheets: sessions.map(({ id }) => ({
            coordinatorSessionId: id,
            markdown: '---\nrunSheet: {}\n---\n# Workflow ' + id,
          })),
        },
      };
    }
    if (reject) return { success: false, message: 'Workflow unavailable' };
    const { coordinatorSessionId } = request;
    notify(request.sessionId, {
      workflowMembership: coordinatorSessionId && {
        coordinatorSessionId,
        title: 'Workflow ' + coordinatorSessionId,
      },
    });
    return { success: true };
  });
  vi.stubGlobal('electronAPI', { on, invoke });
  const dispose = initSessionListListeners();
  const picker = (id: string, showWorkflowPicker = true) => (
    <Provider store={store}>
      <AIInputControls
        sessionId={id}
        workspacePath="/project"
        showWorkflowPicker={showWorkflowPicker}
        modelPickerOpenRequest={0}
        focusInput={() => {}}
        onActionInsert={() => {}}
      />
    </Provider>
  );
  for (const id of ['one', 'two']) {
    store.set(sessionStoreAtom(id), {
      id,
      provider: 'openai-codex',
      messages: [],
      createdAt: 1,
      updatedAt: 1,
      metadata: { tags: ['chat'] },
    });
  }
  try {
    const view = render(picker('one', false));
    expect(screen.queryByRole('button', { name: /^Session workflow/ })).toBeNull();
    view.rerender(picker('one'));
    expect(invoke.mock.calls.some(([channel]) => channel === 'sessions:list')).toBe(false);
    const open = () => fireEvent.click(screen.getByRole('button', { name: /^Session workflow/ }));
    open();
    const option = await screen.findByRole('button', { name: /Workflow lead/ });
    expect(screen.queryByText(/Workflow foreign/)).toBeNull();
    fireEvent.click(option);
    await screen.findByRole('button', { name: 'Session workflow, Workflow lead' });
    expect(invoke).toHaveBeenLastCalledWith('run-sheet:set-membership', {
      sessionId: 'one',
      coordinatorSessionId: 'lead',
      workspacePath: '/project',
    });
    view.rerender(picker('two'));
    expect(screen.getByRole('button', { name: /^Session workflow/ }).textContent).toContain('Join workflow');
    view.rerender(picker('one'));
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Workflow second/ }));
    await screen.findByRole('button', { name: 'Session workflow, Workflow second' });
    reject = true;
    open();
    fireEvent.click(await screen.findByText('Leave workflow'));
    expect((await screen.findByRole('alert')).textContent).toBe('Workflow unavailable');
    expect(store.get(sessionWorkflowAtom('one'))?.coordinatorSessionId).toBe('second');
    reject = false;
    open();
    fireEvent.click(await screen.findByText('Leave workflow'));
    await waitFor(() => expect(store.get(sessionWorkflowAtom('one'))).toBeNull());
    expect(store.get(sessionStoreAtom('one'))?.metadata?.tags).toEqual(['chat']);
    expect(store.get(sessionWorkflowAtom('two'))).toBeNull();
  } finally {
    cleanup();
    dispose();
    vi.unstubAllGlobals();
  }
});

it('lists saved workflows and starts a copy in this chat', async () => {
  const drafts = [{ file: 'bug-fix.md', markdown: '---\nrunSheet: {}\n---\n# Bug fix' }];
  const invoke = vi.fn(async (channel: string, _request?: unknown) =>
    channel === 'sessions:list'
      ? { ...catalog(), runSheets: { sheets: [], incomplete: false, drafts } }
      : { success: false, message: 'This chat already has its own workflow.' });
  vi.stubGlobal('electronAPI', { invoke });
  try {
    render(<Provider store={createStore()}><SessionWorkflowPicker sessionId="chat" workspacePath="/project" /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: /^Session workflow/ }));
    fireEvent.click(await screen.findByText('Bug fix'));
    expect((await screen.findByRole('alert')).textContent).toContain('already has');
    expect(invoke).toHaveBeenLastCalledWith('run-sheet:start-draft', {
      workspacePath: '/project', sessionId: 'chat', file: 'bug-fix.md',
    });
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});
