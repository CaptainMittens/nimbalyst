import React, { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getDefaultStore } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { workstreamStateAtom } from '../../../store/atoms/workstreamState';
import { AgentMode } from '../AgentMode';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { windowModeAtom } from '../../../store/atoms/windowMode';

const superLoop = vi.hoisted(() => ({ stop: vi.fn(), init: vi.fn() }));

vi.mock('../../../store', async () => {
  const { atom } = await import('jotai');
  const { store } = await import('@nimbalyst/runtime/store');
  const selected = atom({ id: 'restored-session', type: 'session' });
  const viewMode = atom('list');
  const role = atom('standard');
  const { activeWorkspacePathAtom } = await import('../../../store/atoms/openProjects');
  return {
    store,
    selectedWorkstreamAtom: () => selected,
    sessionHistoryWidthAtom: atom(260), sessionHistoryCollapsedAtom: atom(false),
    sessionAgentRoleAtom: () => role, isRestoringNavigationAtom: atom(false),
    activeSessionIdAtom: atom(null), viewModeAtom: viewMode, setViewModeAtom: viewMode,
    initSessionList: vi.fn(), initSessionEditors: vi.fn(),
    initAgentModeLayout: (path: string, options?: { setActive?: boolean }) => {
      if (options?.setActive !== false) store.set(activeWorkspacePathAtom, path);
    },
    registerWorkstreamSelectedHook: () => () => {},
    ...Object.fromEntries(['setSelectedWorkstreamAtom', 'setSessionHistoryWidthAtom',
      'addSessionFullAtom', 'refreshSessionListAtom', 'pushNavigationEntryAtom',
      'fetchSessionSharesAtom'].map(name => [name, atom(null, () => {})])),
  };
});
vi.mock('../../../store/atoms/agentFileViewer', async () => { const { atom } = await import('jotai'); return { selectAgentRightPanelModeAtom: atom(null, () => {}), moveWorkstreamEditorAtom: atom(null, () => {}) }; });
vi.mock('../../../store/atoms/blitz', async () => { const { atom } = await import('jotai'); return { blitzAnalysisCreatedAtom: atom(null, () => {}) }; });
vi.mock('../../../store/atoms/agentMode', async () => { const { atom } = await import('jotai'); return { requestOpenSessionAtom: atom(null, () => {}), toggleSessionHistoryCollapsedAtom: atom(null, () => {}) }; });
vi.mock('../../../tips/atoms', async () => { const { atom } = await import('jotai'); return { tipCreateWorktreeSessionRequestAtom: atom(null, () => {}) }; });
vi.mock('../../../store/atoms/appSettings', async () => { const { atom } = await import('jotai'); return { defaultAgentModelAtom: atom(null, () => {}) }; });
vi.mock('../../../store/actions/sessionHistoryActions', async () => { const { atom } = await import('jotai'); return { blitzDialogOpenAtom: atom(null, () => {}), sessionQuickOpenRequestedAtom: atom(null, () => {}), selectSessionActionAtom: atom(null, () => {}), openSessionInTabActionAtom: atom(null, () => {}), createNewSessionActionAtom: atom(null, () => {}), openFirstSessionInEmptyProjectActionAtom: atom(null, () => {}), createNewWorktreeSessionActionAtom: atom(null, () => {}), createWorktreeSessionCoreActionAtom: atom(null, () => {}), addSessionToWorktreeActionAtom: atom(null, () => {}) }; });
vi.mock('../../../hooks/useGitRepoProbe', () => ({ useGitRepoProbe: () => true }));
vi.mock('../../../hooks/useSuperLoop', () => ({ useSuperLoopInit: () => {} }));
vi.mock('../../../store/sessionStateListeners', () => ({ initSessionStateListeners: () => () => {}, updateSessionStateListenerWorkspace: () => {} }));
vi.mock('../../../store/listeners/fileStateListeners', () => ({ initFileStateListeners: () => () => {} }));
vi.mock('../../../store/listeners/fileTreeListeners', () => ({ initFileTreeListeners: () => () => {} }));
vi.mock('../../../store/listeners/sessionListListeners', () => ({ initSessionListListeners: () => () => {} }));
vi.mock('../../../store/listeners/sessionTranscriptListeners', () => ({ initSessionTranscriptListeners: () => () => {} }));
vi.mock('../../../store/listeners/deepLinkListeners', () => ({ initDeepLinkListeners: () => () => {} }));
vi.mock('../../../store/listeners/superLoopListeners', () => ({ initSuperLoopListeners: superLoop.init.mockReturnValue(superLoop.stop) }));
vi.mock('../../../store/listeners/trayListeners', async () => ({
  initTrayListeners: () => () => {}, trayNewSessionRequestAtom: (await import('jotai')).atom(null),
}));
vi.mock('../../AgenticCoding/SessionHistory', async () => ({
  SessionHistory: (await import('../../AgenticCoding/SessionHistoryHeading')).SessionHistoryHeading,
}));
vi.mock('../../TrackerMode/SessionKanbanBoard', () => ({
  SessionKanbanBoard: ({ onCommandCenter }: { onCommandCenter: () => void }) =>
    <button onClick={onCommandCenter}>Open from board</button>,
}));
vi.mock('../../TrackerMode/SessionCommandCenter', async () => {
  const { useContext } = await import('react');
  const { CommandCenterActiveContext } = await import('../../TrackerMode/useLiveCommandCenter');
  return {
    SessionCommandCenter: ({ onBack }: { onBack: () => void }) => {
      const live = useContext(CommandCenterActiveContext);
      return <button data-live={String(live)} onClick={onBack}>Back to Kanban</button>;
    },
  };
});
vi.mock('../../BlitzDialog/BlitzDialog', () => ({ BlitzDialog: () => null }));
vi.mock('../../MetaAgentMode/MetaAgentMode', () => ({ MetaAgentMode: () => null }));
vi.mock('../../AgenticCoding/ResizablePanel', () => ({
  ResizablePanel: ({ leftPanel, rightPanel }: { leftPanel: React.ReactNode; rightPanel: React.ReactNode }) =>
    <>{leftPanel}{rightPanel}</>,
}));
vi.mock('../AgentWorkstreamPanel', () => ({
  AgentWorkstreamPanel: ({ workspacePath, workstreamId }: { workspacePath: string; workstreamId: string }) => {
    // GitOperationsPanel clears saved staging in a passive effect when restored
    // Git status is already clean. Exercise the real persistence path here.
    useEffect(() => { store.set(workstreamStateAtom(workstreamId), { commitMessage: workspacePath }); }, [workspacePath, workstreamId]);
    return null;
  },
}));

afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('opens Command Center directly from the sidebar and keeps Kanban navigation in sync', () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', Object.assign(window, { electronAPI: { invoke: vi.fn(async () => ({})) } }));
  render(<AgentMode workspacePath="/project-32" workspaceName="project-32" />);
  const shortcut = screen.getByRole('button', { name: 'AI Command Center' });
  fireEvent.click(shortcut);
  expect(shortcut.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Back to Kanban' }));
  expect(shortcut.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: 'Open from board' }));
  expect(shortcut.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(shortcut);
  expect(screen.queryByText('Back to Kanban')).toBeNull();
  expect(screen.queryByText('Open from board')).toBeNull();
});

it('lets the Command Center read sessions only while Agent mode is the active app mode', () => {
  vi.useFakeTimers();
  const appStore = getDefaultStore();
  vi.stubGlobal('window', Object.assign(window, { electronAPI: { invoke: vi.fn(async () => ({})) } }));
  appStore.set(windowModeAtom, 'agent');
  render(<AgentMode workspacePath="/project-32" workspaceName="project-32" />);
  fireEvent.click(screen.getByRole('button', { name: 'AI Command Center' }));
  const center = () => screen.getByRole('button', { name: 'Back to Kanban' });
  expect(center().getAttribute('data-live')).toBe('true');
  act(() => { appStore.set(windowModeAtom, 'files'); });
  expect(center().getAttribute('data-live')).toBe('false');
  act(() => { appStore.set(windowModeAtom, 'agent'); });
  expect(center().getAttribute('data-live')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'AI Command Center' }));
  appStore.set(windowModeAtom, 'files');
});

it('initializes persistence before restored child effects and routes writes after a project switch', async () => {
  vi.useFakeTimers();
  const invoke = vi.fn(async (channel: string) => channel === 'workspace:get-state' ? {} : true);
  vi.stubGlobal('window', Object.assign(window, { electronAPI: { invoke } }));
  // A late primary-workspace render must not steal the restored rail selection.
  store.set(activeWorkspacePathAtom, '/restored-project');
  const view = render(<AgentMode workspacePath="/project-32" workspaceName="project-32" />);
  expect(store.get(activeWorkspacePathAtom)).toBe('/restored-project');
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(invoke).toHaveBeenCalledWith('workspace:set-workstream-state', expect.objectContaining({ workspacePath: '/project-32', workstreamId: 'restored-session' }));
  invoke.mockClear();
  view.rerender(<AgentMode workspacePath="/project-01" workspaceName="project-01" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(invoke).toHaveBeenCalledWith('workspace:set-workstream-state', expect.objectContaining({ workspacePath: '/project-01', workstreamId: 'restored-session' }));
  expect(invoke).not.toHaveBeenCalledWith('workspace:set-workstream-state', expect.objectContaining({ workspacePath: '/project-32' }));
});

// Without this listener nobody receives an iteration prompt, so a Super Loop never gets its task.
it('listens for Super Loop prompts once for as long as Agent mode is mounted', () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', Object.assign(window, { electronAPI: { invoke: vi.fn(async () => ({})) } }));
  superLoop.init.mockClear();
  superLoop.stop.mockClear();
  const view = render(<AgentMode workspacePath="/project-32" workspaceName="project-32" />);
  view.rerender(<AgentMode workspacePath="/project-01" workspaceName="project-01" />);
  expect(superLoop.init).toHaveBeenCalledTimes(1);
  expect(superLoop.stop).not.toHaveBeenCalled();
  view.unmount();
  expect(superLoop.stop).toHaveBeenCalledTimes(1);
});
