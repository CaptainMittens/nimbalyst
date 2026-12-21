// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
