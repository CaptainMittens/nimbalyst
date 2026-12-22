import React from 'react';
import type { CreateWorkflowRequest, SaveWorkflowDraftRequest } from '../../../../shared/runSheet';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeWorkspacePathAtom,
  multiProjectModeAtom,
  openProjectsAtom,
} from '../../../store/atoms/openProjects';
import { navigateToNotificationSession } from '../../../store/actions/sessionNotificationNavigation';
import { SessionCommandCenter } from '../SessionCommandCenter';
import { useRestoreHandoffs } from '../useRestoreHandoffs';
import { commandCenterRequestAtom, workflowBuilderRequestAtom } from '../../../store/atoms/commandCenterRequest';
import { sessionListChangeAtom } from '../../../store/atoms/sessionListChange';
import { stytchAuthAtom } from '../../../store/atoms/stytchAuth';
import { laneFor } from '../CommandCenterCards';
import { requestLane, type BoardSession } from '../commandCenterSessions';

// Count how often the Session Map runs its layout. The real layout still runs.
const layoutRuns = vi.hoisted(() => ({ count: 0 }));
vi.mock('dagre-d3-es/src/dagre/layout.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dagre-d3-es/src/dagre/layout.js')>();
  return {
    ...actual,
    layout: (...args: Parameters<typeof actual.layout>) => {
      layoutRuns.count++;
      return actual.layout(...args);
    },
  };
});

vi.mock('../../../store/atoms/openProjects', async () => {
  const { atom } = await import('jotai');
  return { activeWorkspacePathAtom: atom('/one'), multiProjectModeAtom: atom(true), openProjectsAtom: atom([]) };
});
vi.mock('../../../store/actions/sessionNotificationNavigation', () => ({
  navigateToNotificationSession: vi.fn(async () => true),
}));

const projects = ['one', 'two'].map((name) => ({ name, path: '/' + name, openedAt: 1 }));
const row = (id: string, title: string, props = {}) => ({
  id,
  title,
  provider: 'Codex',
  sessionType: 'session',
  updatedAt: 1000,
  ...props,
});
const sessionList = (path: string) => ({
  success: true,
  sessions: (path === '/one'
    ? [
        row('wrapper', 'Release', { sessionType: 'workstream' }),
        row('lead', 'Plan release', { parentSessionId: 'wrapper', phase: 'complete' }),
        row('child', 'Check layout', {
          createdBySessionId: 'lead',
          parentSessionId: 'wrapper',
          hasPendingInteractivePrompt: true,
        }),
        row('child', 'Check layout', {
          createdBySessionId: 'lead',
          parentSessionId: 'wrapper',
          hasPendingInteractivePrompt: true,
        }),
        row('other', 'Test API', { parentSessionId: 'wrapper' }),
        row('old', 'Archived', { isArchived: true }),
        row('private', 'Other project', { workspaceId: '/closed' }),
      ]
    : [row('lead', 'Same ID elsewhere', { provider: 'Claude' })]
  ).map((s) => ({ workspaceId: path, ...s })),
});
const invoke = vi.fn();
const automation = vi.fn();
const readFileContent = vi.fn();
const getRunningSessionIds = vi.fn();
const modalMethods = {
  showModal: HTMLDialogElement.prototype.showModal,
  close: HTMLDialogElement.prototype.close,
};

function mount(open = projects) {
  const store = createStore();
  store.set(stytchAuthAtom, { isAuthenticated: true, user: { user_id: 'alice' } });
  store.set(openProjectsAtom, open);
  render(
    <Provider store={store}>
      <SessionCommandCenter onBack={vi.fn()} />
    </Provider>,
  );
  return store;
}

describe('AI Command Center', () => {
  beforeEach(() => {
    automation.mockResolvedValue({ success: true, items: [] });
    vi.stubGlobal('electronAPI', {
      invoke: (channel: string, ...args: unknown[]) =>
        channel === 'ai:command-center-automation' ? automation(...args) : invoke(channel, ...args),
      readFileContent,
      sessionState: { getRunningSessionIds },
    });
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    invoke.mockImplementation(async (channel, path) =>
      channel === 'sessions:list' ? sessionList(path) : { filePath: null },
    );
    getRunningSessionIds.mockResolvedValue({ success: true, sessionIds: ['child', 'other'] });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.assign(HTMLDialogElement.prototype, modalMethods);
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('opens a blank workflow for the requesting chat project and protects unsaved edits on another request', async () => {
    const store = mount();
    act(() => store.set(workflowBuilderRequestAtom, '/two'));
    const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
    await screen.findByLabelText('Workflow name');
    expect(value('Workflow project')).toBe('/two');
    expect(value('Task name')).toBe('First task');
    expect(store.get(workflowBuilderRequestAtom)).toBeNull();
    fireEvent.change(screen.getByLabelText('Workflow name'), { target: { value: 'Keep my work' } });
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    act(() => store.set(workflowBuilderRequestAtom, '/one'));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(value('Workflow name')).toBe('Keep my work');
    expect(value('Workflow project')).toBe('/two');
    act(() => store.set(workflowBuilderRequestAtom, '/one'));
    fireEvent.click(await screen.findByRole('button', { name: 'Replace draft' }));
    expect(value('Workflow project')).toBe('/one');
    expect(value('Workflow name')).toBe('New workflow');
    expect(invoke.mock.calls.some(([channel]) => channel === 'run-sheet:create-workflow')).toBe(false);
  });

  it('shows a joined session in Workflows without assigning it a task or mixing projects', async () => {
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      const list = sessionList(path);
      return {
        ...list,
        sessions: list.sessions.map(s => s.id === 'other' ? { ...s, workflowCoordinatorSessionId: 'lead' } : s),
        runSheets: { sheets: [{ coordinatorSessionId: 'lead', markdown: '---\nrunSheet: {}\n---\n# Release ' + path }] },
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Workflows' }));
    const roster = within(screen.getByRole('region', { name: 'Workflow participants' }));
    expect(roster.getByText('Release /one')).toBeDefined();
    expect(roster.queryByText('Release /two')).toBeNull();
    fireEvent.click(roster.getByRole('button', { name: /Test API/ }));
    expect(screen.getByRole('dialog').textContent).toContain('Test API');
  });

  it('marks only the filtered snapshot, keeping newer updates and older requests available', async () => {
    let stamp = 1000;
    let seen: any[] = [];
    const writes: any[] = [];
    invoke.mockImplementation(async (channel, arg) => {
      if (channel === 'sessions:recap') {
        if (arg.action === 'mark') {
          writes.push(arg);
          seen = arg.entries;
        }
        return { success: true, entries: seen, revision: writes.length };
      }
      if (channel !== 'sessions:list') return { filePath: null };
      return {
        success: true,
        sessions: sessionList(arg).sessions.map((s) => (s.id === 'child' ? { ...s, updatedAt: stamp } : s)),
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'Needs me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Since my last visit' }));
    await screen.findByText(/First review/);
    expect(writes).toHaveLength(0);
    stamp = 2000;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText(/Newer changes/);
    fireEvent.click(screen.getByRole('button', { name: 'Mark seen for one' }));
    await screen.findByText(/Caught up/);
    expect(writes).toEqual([
      expect.objectContaining({
        account: 'alice',
        workspacePath: '/one',
        entries: [expect.objectContaining({ id: 'child', updatedAt: 1000 })],
      }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Load latest' }));
    await screen.findByText('Session updated');
    fireEvent.click(screen.getByRole('button', { name: /Check layout/ }));
    expect(screen.getByRole('dialog').textContent).toContain('pending request');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Needs me · 1' }));
    expect(screen.getByRole('button', { name: /Check layout/ }).textContent).toContain('Check layout');
  });

  it('shows the resolved check only with a green result and prevents saving a partial project', async () => {
    let incomplete = false;
    let saved: any;
    invoke.mockImplementation(async (channel, arg) => {
      if (channel === 'sessions:recap') {
        if (arg.action === 'mark') saved = arg.entries;
        return { success: true, revision: saved ? 1 : 0, entries: saved ?? [] };
      }
      if (channel !== 'sessions:list') return { filePath: null };
      const gate = saved ? 'green' : 'red';
      const markdown = [
        '---',
        'runSheet: {}',
        '---',
        '```ship',
        'repos:',
        '  - repo: Server',
        '    gate: {result: ' + gate + ', summary: ' + (saved ? 'Tests passed' : 'Schema mismatch') + '}',
        '```',
      ].join('\n');
      return {
        ...sessionList(arg),
        runSheets: { sheets: [{ coordinatorSessionId: 'lead', markdown }], incomplete },
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '/one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Since my last visit' }));
    await screen.findByText(/First review/);
    fireEvent.click(screen.getByRole('button', { name: 'Mark seen for one' }));
    await screen.findByText(/Caught up/);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText(/Newer changes/);
    fireEvent.click(screen.getByRole('button', { name: 'Load latest' }));
    await screen.findByText(/Recovered · Server/);
    expect(screen.getByText(/Schema mismatch/).textContent).toContain('Tests passed');
    incomplete = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText(/Incomplete task data/);
    expect(screen.queryByRole('button', { name: 'Mark seen for one' })).toBeNull();
    expect(screen.queryByText(/Recovered · Server/)).toBeNull();
  });

  it('keeps an unavailable or conflicting review unread and resets when the account changes', async () => {
    let marks = 0;
    invoke.mockImplementation(async (channel, arg) => {
      if (channel === 'sessions:list') return sessionList(arg);
      if (channel !== 'sessions:recap') return { filePath: null };
      if (arg.action === 'mark') {
        marks++;
        return { success: false, message: 'A newer review exists. Reload the recap.' };
      }
      return { success: true, revision: 0, entries: [] };
    });
    const store = mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '/one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Since my last visit' }));
    const save = await screen.findByRole('button', { name: 'Mark seen for one' });
    fireEvent.click(save);
    await screen.findByText(/A newer review exists/);
    expect(screen.queryByText(/Caught up/)).toBeNull();
    act(() => store.set(stytchAuthAtom, { isAuthenticated: false, user: null }));
    await screen.findByText('4 of 4 sessions');
    expect(screen.queryByText(/A newer review exists/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Since my last visit' }));
    await screen.findByRole('button', { name: 'Mark seen for two' });
    expect(invoke).toHaveBeenCalledWith(
      'sessions:recap',
      expect.objectContaining({ account: null, workspacePath: '/two', action: 'read' }),
    );
    expect(marks).toBe(1);
  });

  it('filters reported costs by period without changing today’s tokens or adding repeat events', async () => {
    const day = new Date().setHours(0, 0, 0, 0);
    const prior = (days: number) => new Date(day).setDate(new Date(day).getDate() - days);
    let costUSD = 0.25;
    invoke.mockImplementation(async (channel, path, options) => {
      if (channel !== 'sessions:list') return { filePath: null };
      const list = sessionList(path);
      if (!options?.includeDailyUsage || path !== '/one') return list;
      return {
        success: true,
        sessions: list.sessions.map((s) => ({
          ...s,
          dailyUsage: {
            sessionId: s.id,
            days:
              s.id === 'child'
                ? [
                    { day, tokens: 24, costUSD, unpriced: false },
                    { day: prior(6), tokens: 90, costUSD: 1.5, unpriced: false },
                    { day: prior(7), tokens: 10, costUSD: 100, unpriced: false },
                  ]
                : s.id === 'lead'
                ? [{ day, tokens: 0, costUSD: 0, unpriced: false }]
                : [{ day, tokens: 1, unpriced: true }],
          },
        })),
      };
    });
    const store = mount();
    await screen.findByText('4 of 4 sessions');
    const summary = screen.getByRole('region', { name: 'Usage' });
    expect(summary.textContent).toContain('25');
    expect(summary.textContent).toContain('$0.25');
    expect(summary.textContent).toContain('2 of 4 sessions · 1 of 2 projects');
    invoke.mockClear();
    fireEvent.change(screen.getByLabelText('Spend period'), { target: { value: '7' } });
    expect(summary.textContent).toContain('$1.75');
    expect(summary.textContent).toContain('25');
    expect(invoke).not.toHaveBeenCalled();
    vi.useFakeTimers();
    costUSD = 0.5;
    for (let i = 0; i < 2; i++) {
      store.set(sessionListChangeAtom, { workspacePath: '/one' });
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(summary.textContent).toContain('$2.00');
    }
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '/two' } });
    expect(summary.textContent).toContain('Unknown');
    expect(summary.textContent).not.toContain('$0.00');
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '/one' } });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'Done' } });
    expect(summary.textContent).toContain('$0.00');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Plan release/ }));
    });
    expect(screen.getByRole('dialog').textContent).toContain('$0.00');
  });

  it('controls one queue, keeps the inspector open and targets only the observed running turn', async () => {
    let paused = false;
    const actions: unknown[] = [];
    invoke.mockImplementation(async (channel, path, options) => {
      if (channel === 'ai:command-center-control') {
        actions.push(path);
        if (path.action === 'pause') paused = true;
        if (path.action === 'redirect') return { success: false, message: 'Delivery uncertain.' };
        return { success: true, message: 'Queue paused.' };
      }
      if (channel !== 'sessions:list') return { filePath: null };
      const list = sessionList(path);
      return {
        ...list,
        sessions: list.sessions.map((s) =>
          s.id === 'other' && options?.includeControls
            ? { ...s, controls: { queuePaused: paused, hostTurnId: 't1', canRedirect: true } }
            : s,
        ),
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.click(screen.getByRole('button', { name: /Test API/ }));
    const panel = within(screen.getByRole('dialog'));
    fireEvent.click(panel.getByRole('button', { name: 'Pause queue' }));
    await panel.findByRole('button', { name: 'Resume queue' });
    expect(actions).toEqual([
      expect.objectContaining({ action: 'pause', sessionId: 'other', workspacePath: '/one' }),
    ]);
    fireEvent.click(panel.getByRole('button', { name: 'Redirect' }));
    const submit = panel.getByRole('button', { name: 'Review direction' });
    expect(submit.hasAttribute('disabled')).toBe(true);
    fireEvent.change(panel.getByLabelText('Direction for this turn'), { target: { value: 'Run tests' } });
    fireEvent.click(submit);
    await panel.findByText('Delivery uncertain.');
    expect(actions).toHaveLength(2);
    expect(actions[1]).toMatchObject({
      action: 'redirect',
      message: 'Run tests',
      hostTurnId: 't1',
      sessionId: 'other',
    });
    expect(navigateToNotificationSession).not.toHaveBeenCalled();
  });

  it('offers navigation only when session controls are unavailable', async () => {
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Needs me · 1' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Check layout/ }));
    });
    const panel = within(screen.getByRole('dialog'));
    expect(panel.queryByRole('button', { name: /Stop session|Pause queue|Redirect/ })).toBeNull();
    expect(panel.getByRole('button', { name: 'Open session' }).hasAttribute('disabled')).toBe(false);
  });

  it('scopes by project, keeps one record per session and routes to the original prompt only on request', async () => {
    mount();
    await screen.findByText('4 of 4 sessions');
    expect(screen.queryByText('Archived')).toBeNull();
    expect(screen.queryByText('Other project')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Needs me/ }));
    fireEvent.click(screen.getByRole('button', { name: /Check layout/ }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Release').textContent).toBe('Release');
    fireEvent.click(dialog.getByRole('button', { name: /Plan release/ }));
    expect(dialog.getByRole('heading', { name: 'Plan release' }).textContent).toBe('Plan release');
    fireEvent.click(dialog.getByRole('button', { name: 'Back' }));
    expect(navigateToNotificationSession).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(dialog.getByRole('button', { name: 'Open session' }));
    });
    expect(navigateToNotificationSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: '/one', sessionId: 'child' }),
    );
  });

  it('keeps identical questions distinct, links each to its own card and refreshes the inbox and recap', async () => {
    const question = (key: string) => ({ key, summary: 'Which layout?', kind: 'Question', createdAt: 1000 });
    let requests = [question('q1'), question('q2')];
    let saved: any[] = [];
    invoke.mockImplementation(async (channel, path, options) => {
      if (channel === 'sessions:recap') {
        if (path.action === 'mark') saved = path.entries;
        return { success: true, revision: saved.length ? 1 : 0, entries: saved };
      }
      if (channel !== 'sessions:list') return { filePath: null };
      const list = sessionList(path);
      return {
        success: true,
        sessions: list.sessions.map((s) => (s.id === 'child' && options.includeRequests ? { ...s, requests } : s)),
      };
    });
    const store = mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Needs me · 2' }));
    expect(screen.getAllByText('Which layout?')).toHaveLength(2);
    const first = within(screen.getByRole('article', { name: 'Question 1 · Check layout' }));
    fireEvent.click(first.getByText('Inspect session'));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getAllByText('Which layout?')).toHaveLength(2);
    expect(navigateToNotificationSession).not.toHaveBeenCalled();
    vi.mocked(navigateToNotificationSession).mockResolvedValue(true);
    await act(async () => {
      fireEvent.click(dialog.getByRole('button', { name: /Review question 2/ }));
    });
    expect(store.get(commandCenterRequestAtom)).toMatchObject({
      workspacePath: '/one',
      sessionId: 'child',
      requestKey: 'q2',
    });
    await act(async () => {
      fireEvent.click(first.getByText('Review request'));
    });
    expect(store.get(commandCenterRequestAtom)?.requestKey).toBe('q1');
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '/two' } });
    expect(screen.queryByText('Which layout?')).toBeNull();
    expect(screen.getByText(/No open requests/).textContent).toContain('blocked work');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'Needs me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Since my last visit' }));
    await screen.findByText('2 new requests');
    fireEvent.click(screen.getByRole('button', { name: 'Mark seen for one' }));
    await screen.findByText(/Caught up/);
    expect(JSON.stringify(saved)).not.toContain('Which layout?');
    requests = [question('q2'), question('q3')];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText(/Newer changes/);
    fireEvent.click(screen.getByRole('button', { name: 'Load latest' }));
    await screen.findByText('New request');
    expect(screen.getByText('Request closed').textContent).toContain('closed');
    requests = [question('q2')];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Needs me · 1' }));
    expect(screen.getAllByText('Which layout?')).toHaveLength(1);
  });

  it('sends a scoped request jump only after successful navigation', async () => {
    const store = mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Needs me · 1' }));
    fireEvent.click(screen.getByRole('button', { name: /Check layout/ }));
    const review = screen.getByRole('button', { name: 'Review latest request' });
    vi.mocked(navigateToNotificationSession).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    fireEvent.click(review);
    await screen.findByText(/Could not open this session/);
    expect(store.get(commandCenterRequestAtom)).toBeNull();
    await act(async () => {
      fireEvent.click(review);
    });
    expect(store.get(commandCenterRequestAtom)).toMatchObject({ workspacePath: '/one', sessionId: 'child' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('loads only this session’s edits on demand, labels disk comparisons and never substitutes a git diff', async () => {
    const file = { workspaceId: '/one', sessionId: 'lead', filePath: '/one/form.ts', linkType: 'edited' };
    invoke.mockImplementation(async (channel, path, id, name) => {
      if (channel === 'sessions:list') return sessionList(path);
      if (channel === 'session-files:get-by-sessions')
        return {
          success: true,
          files: [
            file,
            file,
            { ...file, filePath: '/one/missing.ts' },
            { ...file, workspaceId: '/two', filePath: '/two/foreign.ts' },
            { ...file, sessionId: 'other', filePath: '/one/unrelated.ts' },
          ],
        };
      if (channel === 'session:file-diff')
        return name === file.filePath
          ? { source: 'session-history-disk-fallback', unifiedDiff: '@@ -1 +1 @@\n-oldLabel\n+newLabel' }
          : { source: 'none' };
      return { filePath: null };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.click(screen.getByRole('button', { name: /Plan release/ }));
    expect(invoke.mock.calls.some(([c]) => c.startsWith('session-files:'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'View changes' }));
    const diff = await screen.findByRole('button', { name: 'View diff · form.ts' });
    expect(screen.getAllByRole('button', { name: /View diff/ })).toHaveLength(2);
    fireEvent.click(diff);
    await screen.findByText('newLabel');
    expect(invoke).toHaveBeenCalledWith('session:file-diff', '/one', 'lead', '/one/form.ts');
    expect(screen.getByText(/Other edits/).textContent).toContain('disk');
    fireEvent.click(screen.getByRole('button', { name: /View diff · missing/ }));
    await screen.findByText(/No session snapshot/);
    expect(screen.queryByText('newLabel')).toBeNull();
    expect(invoke.mock.calls.some(([c]) => c.startsWith('git:'))).toBe(false);
  });

  it('reads a sheet only on demand, shows evidence and follows its owner in the same project', async () => {
    invoke.mockImplementation(async (channel, path) =>
      channel === 'sessions:list' ? sessionList(path) : { filePath: '/one/plan.md', coordinatorSessionId: 'lead' },
    );
    readFileContent.mockResolvedValue({
      success: true,
      content: [
        '---',
        'runSheet: {}',
        '---',
        '# Launch',
        '```steps',
        'stages: [started, done]',
        'items:',
        '  - {id: 1, owner: this, title: Design, stage: done}',
        '  - {id: 2, owner: child, title: Layout, stage: blocked, evidence: Picker overlaps at 390px}',
        '```',
        '```ship',
        'repos:',
        '  - repo: project',
        '    gate: {result: red, summary: Layout regression, log: reports/layout.log}',
        '  - repo: api',
        '    gate: {result: green, log: "Passed 42 tests"}',
        '```',
      ].join('\n'),
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    expect(readFileContent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.click(screen.getByRole('button', { name: /Plan release/ }));
    const dialog = within(screen.getByRole('dialog'));
    await dialog.findByText('Picker overlaps at 390px');
    expect(dialog.getByText(/1 of 2 accepted/).textContent).toContain('Launch');
    expect(dialog.getByText(/Failed check/).textContent).toContain('Layout regression');
    expect(invoke.mock.calls.some(([c]) => c === 'run-sheet:check-log')).toBe(false);
    fireEvent.click(dialog.getByText(/View check · project/));
    const openLog = dialog.getByRole('button', { name: /Open log/ });
    invoke.mockResolvedValueOnce(null);
    fireEvent.click(openLog);
    await dialog.findByText(/Log unavailable/);
    invoke.mockResolvedValueOnce({ text: 'Breakpoint failed', truncated: true });
    fireEvent.click(openLog);
    await dialog.findByText('Breakpoint failed');
    expect(invoke).toHaveBeenCalledWith('run-sheet:check-log', {
      workspacePath: '/one',
      sessionId: 'lead',
      log: 'reports/layout.log',
    });
    expect(dialog.getByText(/Showing the first/).textContent).toContain('256 KiB');
    fireEvent.click(dialog.getByText(/View check · api/));
    expect(dialog.getByText('Passed 42 tests').tagName).toBe('PRE');
    fireEvent.click(dialog.getByRole('button', { name: /Owner · Check layout/ }));
    await dialog.findByText('Picker overlaps at 390px');
    expect(dialog.getByRole('heading', { name: 'Check layout' }).textContent).toBe('Check layout');
    expect(navigateToNotificationSession).not.toHaveBeenCalled();
  });

  it('restores only after the account loads and picks up rail projects outside Command Center', async () => {
    function Workspace() {
      useRestoreHandoffs('/one');
      return null;
    }
    const store = createStore();
    store.set(openProjectsAtom, projects);
    render(
      <Provider store={store}>
        <Workspace />
      </Provider>,
    );
    expect(automation).not.toHaveBeenCalled();
    await act(async () => {
      store.set(stytchAuthAtom, { isAuthenticated: true, user: { user_id: 'alice' } });
    });
    expect(automation.mock.calls.map(([request]) => request)).toEqual([
      { action: 'restore', workspacePath: '/one' },
      { action: 'restore', workspacePath: '/two' },
    ]);
    automation.mockClear();
    await act(async () => {
      store.set(multiProjectModeAtom, false);
    });
    expect(automation.mock.calls.map(([request]) => request.workspacePath)).toEqual(['/one']);
  });

  it('chains open tasks assigned to the previous recipient and defaults each new leg to approval', async () => {
    automation.mockImplementation(async ({ action }) =>
      action === 'arm' ? { success: true, message: 'Saved.' } : { success: true, items: [] },
    );
    planningBoard();
    await showTasks();
    fireEvent.click(screen.getByText('Build page'));
    const panel = within(screen.getByRole('dialog'));
    fireEvent.click(panel.getByText('Hand off'));
    fireEvent.change(panel.getByLabelText('Destination session'), { target: { value: 'other' } });
    fireEvent.change(panel.getByLabelText('When to send'), { target: { value: 'automatic' } });
    const save = panel.getByLabelText('Save workflow across restarts') as HTMLInputElement;
    expect(save.checked).toBe(false);
    fireEvent.click(save);
    fireEvent.click(panel.getByText('Add next handoff'));
    expect((panel.getByText('Schedule handoff') as HTMLButtonElement).disabled).toBe(true);
    const task = panel.getByLabelText('After acceptance of');
    expect(task.textContent).toContain('Run tests');
    expect(task.textContent).not.toMatch(/Build page|Publish API|Seed data/);
    fireEvent.change(task, { target: { value: 'test' } });
    fireEvent.change(panel.getByLabelText('Send to'), { target: { value: 'lead' } });
    fireEvent.change(panel.getByLabelText('Instructions'), { target: { value: 'Confirm release readiness.' } });
    const preview = panel.getByLabelText('Handoff 2 preview').textContent;
    expect(preview).toContain('Run tests\nAccepted');
    fireEvent.click(panel.getByText('Schedule handoff'));
    await panel.findByText('Saved.');
    expect(automation).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'arm',
        persistent: true,
        automatic: true,
        next: [
          {
            automatic: false,
            request: expect.objectContaining({
              source: expect.objectContaining({ id: 'other' }),
              target: expect.objectContaining({ id: 'lead' }),
              preview,
            }),
          },
        ],
      }),
    );
  });
  it('schedules a frozen prompt, displays the pending approval and dismisses the receipt', async () => {
    let state = '';
    automation.mockImplementation(async ({ action }) => {
      if (action === 'list')
        return {
          success: true,
          items: state
            ? [
                {
                  id: 'watch',
                  state,
                  task: 'Layout review',
                  source: 'Check layout',
                  destination: 'Test API',
                  workspacePath: '/one',
                  automatic: false,
                  message: state === 'queued' ? 'Queued for Test API.' : 'Ready for approval',
                },
              ]
            : [],
        };
      state = action === 'arm' ? 'ready' : action === 'approve' ? 'queued' : '';
      return { success: true, message: 'Scheduled.' };
    });
    planningBoard();
    await showTasks();
    fireEvent.click(screen.getByText('Build page'));
    const panel = within(screen.getByRole('dialog'));
    fireEvent.click(panel.getByText('Hand off'));
    fireEvent.change(panel.getByLabelText('Destination session'), { target: { value: 'other' } });
    fireEvent.click(panel.getByLabelText('Include evidence and file references'));
    const timing = panel.getByLabelText('When to send') as HTMLSelectElement;
    expect(timing.value).toBe('now');
    fireEvent.change(timing, { target: { value: 'automatic' } });
    expect(panel.getByText(/without asking again/)).toBeTruthy();
    fireEvent.change(timing, { target: { value: 'approval' } });
    const preview = panel.getByLabelText('Handoff preview').textContent;
    expect(preview).toContain('Build page\nAccepted');
    expect(preview).not.toMatch(/390px|built/);
    fireEvent.click(panel.getByText('Schedule handoff'));
    await panel.findByText('Scheduled.');
    expect(automation).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'arm',
        automatic: false,
        request: expect.objectContaining({ preview, includeEvidence: false }),
      }),
    );
    fireEvent.click(panel.getByText('Done'));
    fireEvent.click(panel.getByRole('button', { name: /Close/ }));
    const scheduled = within(await screen.findByRole('region', { name: 'Scheduled handoffs' }));
    const needsMe = screen.getByRole('button', { name: /Needs me ·/ });
    const before = needsMe.textContent;
    fireEvent.click(needsMe);
    fireEvent.click(screen.getByText(/Review scheduled handoffs across this window/));
    expect(document.activeElement).toBe(scheduled.getByText('Review and approve'));
    fireEvent.click(scheduled.getByText('Review and approve'));
    await scheduled.findByText('Queued for Test API.');
    expect(needsMe.textContent).not.toBe(before);
    expect(automation).toHaveBeenCalledWith({ action: 'approve', id: 'watch' });
    await act(async () => {
      fireEvent.click(scheduled.getByText('Dismiss receipt'));
    });
    expect(automation).toHaveBeenCalledWith({ action: 'cancel', id: 'watch' });
    expect(screen.queryByText('Layout review')).toBeNull();
  });

  it('previews just one task and queues the reviewed evidence to another local session', async () => {
    const markdown = [
      '---',
      'runSheet: {}',
      '---',
      '# Release',
      '```steps',
      'stages: [started, done]',
      'items:',
      '  - {id: ui, owner: this, title: Build page, stage: done, evidence: 42 tests passed, files: [page.tsx]}',
      '  - {id: backend, owner: other, title: Other task, evidence: Private notes}',
      '```',
    ].join('\n');
    const queue = vi.fn(async (_request: unknown) => ({ success: true, message: 'Queued for Test API.' }));
    invoke.mockImplementation(async (channel, path) => {
      if (channel === 'ai:command-center-handoff') return queue(path);
      if (channel !== 'sessions:list') return { filePath: null };
      return {
        ...sessionList(path),
        runSheets: {
          incomplete: false,
          sheets: path === '/one' ? [{ coordinatorSessionId: 'lead', markdown }] : [],
        },
      };
    });
    mount();
    await showTasks();
    fireEvent.click(screen.getByText('Build page'));
    const panel = within(screen.getByRole('dialog'));
    fireEvent.click(panel.getByText('Hand off'));
    const picker = panel.getByLabelText('Destination session');
    expect(picker.textContent).not.toMatch(/Plan release|Same ID elsewhere|Archived/);
    fireEvent.change(picker, { target: { value: 'other' } });
    fireEvent.change(panel.getByLabelText('Handoff purpose'), { target: { value: 'continue' } });
    fireEvent.change(panel.getByLabelText('Handoff note'), { target: { value: 'Check mobile first.' } });
    const preview = panel.getByLabelText('Handoff preview');
    expect(preview.textContent).not.toMatch(/42 tests|page.tsx/);
    fireEvent.click(panel.getByLabelText(/Include evidence/));
    const reviewed = preview.textContent;
    expect(reviewed).toMatch(/Continue handoff/);
    expect(reviewed).toContain('Check mobile first.');
    expect(reviewed).toContain('42 tests passed');
    expect(reviewed).toContain('page.tsx');
    expect(reviewed).not.toMatch(/Private notes|Other task/);
    expect(queue).not.toHaveBeenCalled();
    fireEvent.click(panel.getByText('Queue handoff'));
    await panel.findByText('Queued for Test API.');
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue).toHaveBeenCalledWith(
      expect.objectContaining({
        workspacePath: '/one',
        source: expect.objectContaining({ id: 'lead' }),
        target: expect.objectContaining({ id: 'other' }),
        task: { coordinatorSessionId: 'lead', stepId: 'ui' },
        preview: reviewed,
      }),
    );
    expect(panel.queryByText('Queue handoff')).toBeNull();
    expect(navigateToNotificationSession).not.toHaveBeenCalled();
  });

  it('keeps a cancelled session handoff editable, shows paused queues and rejects a changed recipient', async () => {
    let title = 'Test API';
    const queue = vi.fn(async () => ({ success: false, cancelled: true, message: 'Cancelled.' }));
    invoke.mockImplementation(async (channel, path) => {
      if (channel === 'ai:command-center-handoff') return queue();
      if (channel !== 'sessions:list') return { filePath: null };
      return {
        success: true,
        sessions: sessionList(path).sessions.map((s) =>
          s.id === 'other'
            ? { ...s, title, controls: { queuePaused: true } }
            : s.id === 'child'
            ? { ...s, remoteHostDeviceId: 'remote' }
            : s,
        ),
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.click(screen.getByRole('button', { name: /Plan release/ }));
    const panel = within(screen.getByRole('dialog'));
    fireEvent.click(panel.getByText('Hand off'));
    const picker = panel.getByLabelText('Destination session');
    expect(picker.textContent).not.toMatch(/Check layout|Same ID elsewhere/);
    fireEvent.change(picker, { target: { value: 'other' } });
    expect(panel.getByText(/This handoff will wait/).textContent).toContain('Queue paused');
    expect((panel.getByText('Queue handoff') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(panel.getByLabelText('Handoff note'), { target: { value: 'Verify the release.' } });
    await act(async () => {
      fireEvent.click(panel.getByText('Queue handoff'));
    });
    expect(queue).toHaveBeenCalledTimes(1);
    expect((panel.getByLabelText('Handoff note') as HTMLTextAreaElement).value).toBe('Verify the release.');
    title = 'New name';
    fireEvent.click(screen.getByText('Refresh'));
    await panel.findByText(/destination changed/i);
    expect((panel.getByText('Queue handoff') as HTMLButtonElement).disabled).toBe(true);
    expect(queue).toHaveBeenCalledTimes(1);
  });

  async function showTasks() {
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.change(screen.getByLabelText('Cards'), { target: { value: 'task' } });
  }

  it('shows live branch approvals separately and sends the selected task ID', async () => {
    const state = {
      id: 'release',
      workspacePath: '/one',
      persistent: true,
      state: 'ready',
      total: 2,
      layout: [
        [{ independent: false, tasks: ['ui'] }],
        [
          { independent: false, tasks: ['test'] },
          { independent: true, tasks: ['audit'] },
        ],
      ],
      titles: ['Build page', 'Run tests', 'Audit'],
      acceptedIds: ['ui'],
      readyIds: ['test', 'audit'],
      queuedIds: [],
      steps: ['other', 'lead'].map((destinationId) => ({
        coordinatorSessionId: 'lead',
        stepId: 'ui',
        sourceId: 'child',
        source: 'Check layout',
        destinationId,
        destination: destinationId,
        automatic: false,
      })),
    };
    automation.mockImplementation(async ({ action }) =>
      action === 'list' ? { success: true, items: [state] } : { success: true },
    );
    planningBoard(false, true);
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Workflows' }));
    await screen.findByText(/2 awaiting approval/);
    expect(screen.getByRole('button', { name: /02B Audit.*Needs approval/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Review and approve · Audit/ }));
    await waitFor(() =>
      expect(automation).toHaveBeenCalledWith({ action: 'approve', id: 'release', stepId: 'audit' }),
    );
  });

  it('previews a join, preserves instructions and schedules only after explicit review', async () => {
    automation.mockImplementation(async ({ action }) =>
      action === 'arm' ? { success: true, message: 'Saved route.' } : { success: true, items: [] },
    );
    planningBoard(false, true);
    await screen.findByText('4 of 4 sessions');
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
    function pick(label: string, title: string) {
      const box = screen.getByLabelText(label) as HTMLSelectElement;
      const option = Array.from(box.options).find((o) => o.text.includes(title))!;
      fireEvent.change(box, { target: { value: option.value } });
    }
    click('Workflows');
    expect(screen.getByLabelText('Starting task').textContent).not.toContain('Publish API');
    pick('Starting task', 'Build page');
    pick('Task to add', 'Run tests');
    click('Add next step');
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Check layout first' } });
    pick('Task to add', 'Audit');
    click('Split step');
    pick('Approval', 'Automatic');
    pick('Task to add', 'Notes');
    click('Add break-off');
    pick('Task to add', 'Sign off');
    click('Add next step');
    click(/02A Run tests/);
    expect((screen.getByLabelText('Instructions') as HTMLTextAreaElement).value).toBe('Check layout first');
    click('Run preview');
    click('Accept task & continue');
    click(/02B Audit/);
    click('Accept task & continue');
    expect(screen.getByText(/Join · 1 of 2/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /03 Sign off.*Waiting/ })).toBeTruthy();
    click('Approve handoff');
    click('Accept task & continue');
    expect(screen.getByRole('button', { name: /03 Sign off.*Needs approval/ })).toBeTruthy();
    click('Approve handoff');
    click('Accept task & continue');
    expect(screen.getByText(/Required tasks complete/)).toBeTruthy();
    expect(automation.mock.calls.some(([req]) => req.action === 'arm')).toBe(false);
    click('Edit workflow');
    click('Schedule workflow');
    await screen.findByText('Saved route.');
    const input = automation.mock.calls.find(([req]) => req.action === 'arm')![0];
    expect(input.layout[1].map((l: { independent: boolean }) => l.independent)).toEqual([false, false, true]);
    expect(input.request.preview).toContain('Check layout first');
    expect(input.next[2].request.preview).toContain('test · Run tests + audit · Audit');
    expect(input.next[2].request.preview).not.toContain('Notes');
  });

  it('keeps a required lane, detects conflicting prerequisites and supports extending a break-off', async () => {
    planningBoard(false, true);
    await screen.findByText('4 of 4 sessions');
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
    function pick(label: string, title: string) {
      const box = screen.getByLabelText(label) as HTMLSelectElement;
      const option = Array.from(box.options).find((o) => o.text.includes(title))!;
      fireEvent.change(box, { target: { value: option.value } });
    }
    click('Workflows');
    pick('Starting task', 'Audit');
    pick('Task to add', 'Run tests');
    click('Add next step');
    pick('Task to add', 'Build page');
    click('Add break-off');
    expect(screen.getByRole('alert').textContent).toContain('Planning requires ui before test');
    expect((screen.getByText('Schedule workflow') as HTMLButtonElement).disabled).toBe(true);
    click('Remove task');
    click(/02 Run tests/);
    pick('Task to add', 'Sign off');
    click('Add break-off');
    pick('Task to add', 'Notes');
    click('Extend this path');
    expect(screen.getByText('After Sign off')).toBeTruthy();
    click(/02A Run tests/);
    expect((screen.getByLabelText('Path behavior') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByText('Remove task') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText('Schedule workflow') as HTMLButtonElement).disabled).toBe(false);
  });

  it('resumes the selected preview task and its approval until a restart or an edit', async () => {
    mount();
    await screen.findByText('4 of 4 sessions');
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    const progress = () => screen.getByText(/required tasks accepted/).textContent;
    click('Workflows');
    click('Load example');
    click('Run preview');
    click('Accept task & continue');
    click('Approve handoff');
    click('Edit workflow');
    click('Run preview');
    expect(progress()).toBe('1 of 5 required tasks accepted');
    // Continue the already approved branch without approving it a second time.
    click('Accept task & continue');
    expect(progress()).toBe('2 of 5 required tasks accepted');
    click('Restart preview');
    expect(progress()).toBe('0 of 5 required tasks accepted');
    click('Accept task & continue');
    click('Approve handoff');
    click('Edit this path');
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Check small windows too' } });
    click('Run preview');
    expect(progress()).toBe('0 of 5 required tasks accepted');
    click('Accept task & continue');
    expect(screen.queryByRole('button', { name: 'Accept task & continue' })).toBeNull();
    click('Approve handoff');
    click('Accept task & continue');
    expect(progress()).toBe('2 of 5 required tasks accepted');
  });

  it('opens an editable workflow with no sessions or sheets and previews a split without writing', async () => {
    invoke.mockResolvedValue({ success: true, sessions: [] });
    mount();
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
    await screen.findByText('0 of 0 sessions');
    click('Workflows');
    fireEvent.change(screen.getByLabelText('Task name'), { target: { value: 'Check the API' } });
    click('Split step');
    click('Add break-off');
    click('Add next step');
    expect((screen.getByRole('button', { name: /02A Check the API/ }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Create Planning sheet' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    click('Run preview');
    click('Accept task & continue');
    expect(screen.getByText(/Join · 0 of 2/).textContent).toBe('Join · 0 of 2 required paths ready');
    expect(invoke.mock.calls.some(([c]) => c === 'run-sheet:create-workflow')).toBe(false);
    expect(automation.mock.calls.some(([r]) => r.action === 'arm')).toBe(false);
  });

  it('opens from Agent workload and keeps edits across views until the draft is replaced', async () => {
    invoke.mockImplementation(async (channel, request) =>
      channel === 'sessions:list' ? sessionList(request) : { filePath: null },
    );
    mount();
    await screen.findByText('4 of 4 sessions');
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    click('Agent workload');
    click('Build workflow');
    click('Start blank');
    click('Add next step');
    fireEvent.change(screen.getByLabelText('Task name'), { target: { value: 'Check layout' } });
    click('Work');
    click('Workflows');
    expect((screen.getByLabelText('Task name') as HTMLInputElement).value).toBe('Check layout');
    fireEvent.change(screen.getByLabelText('Workflow project'), { target: { value: '/two' } });
    expect((screen.getByLabelText('Assigned session') as HTMLSelectElement).value).toBe('');
    expect((screen.getByRole('button', { name: 'Create Planning sheet' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    click('Load example');
    click('Keep editing');
    expect((screen.getByLabelText('Task name') as HTMLInputElement).value).toBe('Check layout');
    click('Load example');
    click('Replace draft');
    expect((screen.getByLabelText('Task name') as HTMLInputElement).value).toBe('Check accessibility');
    click('Run preview');
    click('Accept task & continue');
    expect(
      screen.getByRole('button', { name: /04 Release sign-off.*Waiting/ }).getAttribute('aria-current'),
    ).not.toBe('step');
  });

  it('opens a saved workflow, edits every part and saves it back without needing sessions', async () => {
    const items = (extra = '') =>
      '---\nrunSheet: {}\n---\n# Bug fix\n\n```steps\nstages: [started, done]\nitems:\n' +
      '  - {id: find, title: Find, owner: reviewer}\n  - {id: step-3, title: Repair, dependsOn: [find]}\n' + extra + '```\n';
    const drafts = [
      { file: 'bug-fix.md', markdown: items() },
      { file: 'odd.md', markdown: items('  - {id: loose, title: Loose}\n').replace('Bug fix', 'Odd shape') },
    ];
    let request: SaveWorkflowDraftRequest | undefined;
    invoke.mockImplementation(async (channel, value) => {
      if (channel === 'run-sheet:save-draft') {
        request = value;
        return { success: true, draft: { file: 'bug-fix.md', markdown: 'saved' } };
      }
      if (channel !== 'sessions:list') return { filePath: null };
      const result = sessionList(value);
      return value === '/two' ? { ...result, runSheets: { sheets: [], incomplete: false, drafts } } : result;
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
    click('Workflows');
    expect((screen.getByRole('option', { name: /Odd shape/ }) as HTMLOptionElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Saved workflow'), { target: { value: '0' } });
    expect((screen.getByLabelText('Workflow name') as HTMLInputElement).value).toBe('Bug fix');
    expect((screen.getByLabelText('Workflow project') as HTMLSelectElement).value).toBe('/two');
    expect((screen.getByRole('button', { name: 'Saved' }) as HTMLButtonElement).disabled).toBe(true);
    click('Add next step');
    fireEvent.change(screen.getByLabelText('Task name'), { target: { value: 'Verify' } });
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Replay it' } });
    fireEvent.change(screen.getByLabelText('Assigned session'), { target: { value: '' } });
    click('Save workflow');
    await screen.findByRole('button', { name: 'Saved' });
    expect(request).toMatchObject({
      workspacePath: '/two', title: 'Bug fix', draft: drafts[0],
      tasks: [{ id: 'find', sessionId: 'reviewer' }, { id: 'step-3' }, { title: 'Verify', note: 'Replay it', sessionId: '' }],
    });
    expect(new Set(request!.tasks.map((t) => t.id)).size).toBe(3);
    fireEvent.change(screen.getByLabelText('Workflow project'), { target: { value: '/one' } });
    click('Save workflow');
    await screen.findByRole('button', { name: 'Saved' });
    expect(request).toMatchObject({ workspacePath: '/one', draft: undefined, template: 'saved' });
    click('Start blank');
    expect(screen.queryByText(/Unsaved edits will be lost/)).toBeNull();
  });

  it('creates a sheet from a draft, keeps instructions and waits for a separate scheduling action', async () => {
    automation.mockImplementation(async ({ action }) =>
      action === 'arm' ? { success: true, message: 'Draft scheduled.' } : { success: true, items: [] },
    );
    let saved: CreateWorkflowRequest | undefined;
    invoke.mockImplementation(async (channel, request) => {
      if (channel === 'run-sheet:create-workflow') {
        saved = request;
        return { success: true };
      }
      if (channel !== 'sessions:list') return { filePath: null };
      const result = sessionList(request);
      if (!saved || request !== saved.workspacePath) return result;
      const markdown = [
        '---',
        'runSheet: {}',
        '---',
        '# ' + saved.title,
        '```steps',
        'stages: [started, done]',
        'items:',
        ...saved.tasks.map(
          (t, i) =>
            '  - ' +
            JSON.stringify({
              id: t.id,
              title: t.title,
              owner: t.sessionId === saved!.coordinatorSessionId ? 'this' : t.sessionId,
              dependsOn: i ? [saved!.tasks[0].id] : undefined,
            }),
        ),
        '```',
      ].join('\n');
      return {
        ...result,
        runSheets: { incomplete: false, sheets: [{ coordinatorSessionId: saved.coordinatorSessionId, markdown }] },
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
    click('Workflows');
    fireEvent.change(screen.getByLabelText('Workflow name'), { target: { value: 'Release' } });
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Review mobile' } });
    click('Create Planning sheet');
    await screen.findByText('Schedule workflow');
    expect(saved).toMatchObject({ workspacePath: '/one', title: 'Release' });
    expect(saved!.tasks).toHaveLength(2);
    expect(saved!.tasks[0].sessionId).not.toBe(saved!.tasks[1].sessionId);
    expect((screen.getByLabelText('Instructions') as HTMLTextAreaElement).value).toBe('Review mobile');
    expect(automation.mock.calls.some(([r]) => r.action === 'arm')).toBe(false);
    await waitFor(() => expect((screen.getByText('Schedule workflow') as HTMLButtonElement).disabled).toBe(false));
    click('Schedule workflow');
    await screen.findByText('Draft scheduled.');
    expect(automation.mock.calls.find(([r]) => r.action === 'arm')?.[0].request.preview).toContain(
      'Review mobile',
    );
  });

  it('keeps Create Planning sheet enabled when an assigned session is renamed during the edit', async () => {
    let renamed = false;
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      const list = sessionList(path);
      return {
        ...list,
        sessions: list.sessions.map((s) => (renamed && s.id === 'child' ? { ...s, title: 'Renamed child' } : s)),
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Workflows' }));
    const create = () => screen.getByRole('button', { name: 'Create Planning sheet' }) as HTMLButtonElement;
    expect(create().disabled).toBe(false);
    renamed = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await within(screen.getByLabelText('Sheet coordinator')).findByRole('option', {
      name: 'Renamed child · Codex',
    });
    expect(screen.queryByText(/Assign a local session to step/)).toBeNull();
    expect(create().disabled).toBe(false);
  });

  it('defaults the sheet coordinator to a session without a sheet and marks the ones that have one', async () => {
    let saved: CreateWorkflowRequest | undefined;
    const markdown = [
      '---',
      'runSheet: {}',
      '---',
      '# Existing',
      '```steps',
      'stages: [started, done]',
      'items:',
      '  - {id: old, title: Old task, owner: other}',
      '```',
    ].join('\n');
    invoke.mockImplementation(async (channel, request) => {
      if (channel === 'run-sheet:create-workflow') {
        saved = request;
        return { success: true };
      }
      if (channel !== 'sessions:list') return { filePath: null };
      return {
        ...sessionList(request),
        runSheets: { incomplete: false, sheets: request === '/one' ? [{ coordinatorSessionId: 'child', markdown }] : [] },
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Workflows' }));
    // The first task's session (Check layout) already owns a sheet, so a free session is the default.
    const coordinators = within(screen.getByLabelText('Sheet coordinator'));
    const owner = await coordinators.findByRole('option', { name: 'Check layout · Codex · has a sheet' });
    expect((owner as HTMLOptionElement).disabled).toBe(true);
    expect((coordinators.getByRole('option', { name: 'Test API · Codex' }) as HTMLOptionElement).disabled).toBe(
      false,
    );
    expect(coordinators.getByRole('option', { name: 'Default: Test API' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Create Planning sheet' }));
    await screen.findByText('Schedule workflow');
    expect(saved?.coordinatorSessionId).toBe('other');
  });

  describe('after the workflow is saved as a Planning sheet', () => {
    async function save() {
      invoke.mockImplementation(async (channel, request) =>
        channel === 'run-sheet:create-workflow'
          ? { success: true }
          : channel === 'sessions:list'
          ? sessionList(request)
          : { filePath: null },
      );
      mount();
      await screen.findByText('4 of 4 sessions');
      fireEvent.click(screen.getByRole('button', { name: 'Workflows' }));
      fireEvent.click(screen.getByRole('button', { name: 'Create Planning sheet' }));
      await screen.findByText('Schedule workflow');
    }

    it('starts a new draft without asking to replace work that is already saved', async () => {
      await save();
      fireEvent.click(screen.getByRole('button', { name: 'Start blank' }));
      expect(screen.queryByText(/Replace the current draft/)).toBeNull();
      expect((screen.getByLabelText('Workflow name') as HTMLInputElement).value).toBe('New workflow');
    });

    it('still asks before replacing edits made after the save', async () => {
      await save();
      fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Review mobile' } });
      fireEvent.click(screen.getByRole('button', { name: 'Load example' }));
      expect(screen.getByText(/Replace the current draft/)).toBeDefined();
    });
  });

  function planningBoard(shared = false, branches = false) {
    let markdown = [
      '---',
      'runSheet: {}',
      '---',
      '# Release board',
      '```steps',
      'stages: [built, verified, shipped]',
      'acceptedAt: verified',
      'items:',
      '  - {id: ui, title: Build page, owner: child, stage: built, evidence: Screenshot at 390px}',
      '  - {id: db, title: Seed data, owner: child}',
      '  - {id: test, title: Run tests, owner: other, dependsOn: ui}',
      ...(branches
        ? [
            '  - {id: audit, title: Audit, owner: lead}',
            '  - {id: notes, title: Notes, owner: other}',
            '  - {id: sign, title: Sign off, owner: child}',
          ]
        : []),
      '  - {id: api, title: Publish API, stage: blocked, evidence: Missing token}',
      '```',
    ].join('\n');
    const elsewhere =
      markdown
        .replace('Build page', 'Build preview')
        .replace('owner: child', 'owner: this')
        .split('  - {id: db')[0] + '```';
    if (shared)
      markdown = markdown.replace(
        'owner: child, stage: built',
        'owner: child, collaborators: [other, other, child], stage: built',
      );
    const assign = vi.fn(async (request) => {
      if (request.expected !== markdown) return { success: false, message: 'Plan changed on disk' };
      markdown = markdown.replace(
        'owner: child, stage: built',
        'owner: child, collaborators: [other], stage: built',
      );
      return { success: true };
    });
    const move = vi.fn(async (request) => {
      if (request.expected !== markdown) return { success: false, message: 'Plan changed on disk' };
      markdown = markdown.replace('stage: built', 'stage: ' + request.stage);
      return { success: true };
    });
    invoke.mockImplementation(async (channel, path) => {
      if (channel === 'run-sheet:move-step') return move(path);
      if (channel === 'run-sheet:assign-step') return assign(path);
      if (channel !== 'sessions:list') return { filePath: null };
      return {
        ...sessionList(path),
        runSheets: {
          incomplete: false,
          sheets: [{ coordinatorSessionId: 'lead', markdown: path === '/one' ? markdown : elsewhere }],
        },
      };
    });
    mount();
    return {
      move,
      assign,
      markdown,
      change: () => {
        markdown += '\nNew note';
      },
    };
  }

  it('moves just one task after confirmation, unlocks downstream work and keeps session totals', async () => {
    const { move, markdown } = planningBoard();
    await showTasks();
    expect(screen.getByText(/4 of 4 tasks/)).toBeTruthy();
    expect(screen.queryByLabelText('Move Run tests')).toBeNull();
    expect(screen.queryByLabelText('Move Publish API')).toBeNull();
    expect(screen.getByText('Missing token')).toBeTruthy();
    const propose = () => fireEvent.change(screen.getByLabelText('Move Build page'), { target: { value: '2' } });
    propose();
    fireEvent.click(screen.getByText('Cancel'));
    expect(move).not.toHaveBeenCalled();
    propose();
    fireEvent.click(screen.getByText('Confirm move'));
    await screen.findByLabelText('Move Run tests');
    expect(move).toHaveBeenCalledTimes(1);
    expect(move).toHaveBeenCalledWith({
      workspacePath: '/one',
      coordinatorSessionId: 'lead',
      stepId: 'ui',
      stage: 'verified',
      expected: markdown,
    });
    expect((screen.getByLabelText('Move Build page') as HTMLSelectElement).value).toBe('2');
    expect((screen.getByLabelText('Move Build preview') as HTMLSelectElement).value).toBe('1');
    expect((screen.getByLabelText('Move Seed data') as HTMLSelectElement).value).toBe('0');
    fireEvent.change(screen.getByLabelText('Group by'), { target: { value: 'none' } });
    fireEvent.change(screen.getByLabelText('Task status'), { target: { value: 'Accepted' } });
    expect(screen.getByText(/1 of 5 tasks/)).toBeTruthy();
    expect(screen.queryByText('Seed data')).toBeNull();
    expect(screen.getByText('4 of 4 sessions')).toBeTruthy();
    fireEvent.click(screen.getByText('Build page'));
    const panel = within(screen.getByRole('dialog'));
    expect(panel.getByText('Screenshot at 390px')).toBeTruthy();
    expect(panel.queryByText(/Seed data/)).toBeNull();
    fireEvent.click(panel.getByText(/Required by · Run tests/));
    expect(panel.getByText(/Run tests · Planned/)).toBeTruthy();
    fireEvent.click(panel.getByText('Back'));
    expect(panel.getByText('Screenshot at 390px')).toBeTruthy();
  });

  it('shows shared tasks under each session with one board card, one dependency and one move', async () => {
    const { move } = planningBoard(true);
    await showTasks();
    expect(screen.getAllByText('Build page')).toHaveLength(1);
    expect(screen.getByText('Build page').closest('article')?.textContent).toContain('Test API');
    fireEvent.click(screen.getByRole('button', { name: 'Session Map' }));
    expect(screen.getAllByText('Required before')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Agent workload' }));
    const assignments = screen.getAllByRole('button', { name: /^Build page · / });
    expect(assignments).toHaveLength(2);
    fireEvent.click(assignments.find((button) => button.getAttribute('aria-label')?.includes('Test API'))!);
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByRole('heading', { name: 'Test API' }).textContent).toBe('Test API');
    fireEvent.click(dialog.getByText('Close'));
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.change(screen.getByLabelText('Session status'), { target: { value: 'Running' } });
    expect(screen.getAllByText('Build page')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Move Build page'), { target: { value: '2' } });
    fireEvent.click(screen.getByText('Confirm move'));
    await screen.findByLabelText('Move Run tests');
    expect(move).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Build page').closest('article')?.textContent).toContain('Accepted');
  });

  it('counts work, blockers and usage once across workstreams and follows filtered collaborators', async () => {
    const markdown = [
      '---',
      'runSheet: {}',
      '---',
      '```steps',
      'stages: [started, done]',
      'items: [{id: page, title: Share layout, owner: child, collaborators: [other, old, missing], stage: blocked, evidence: Fix layout}]',
      '```',
    ].join('\n');
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      if (path !== '/one') return sessionList(path);
      return {
        success: true,
        sessions: sessionList(path).sessions.map((s) => ({
          ...s,
          hasPendingInteractivePrompt: false,
          parentSessionId: s.id === 'other' ? undefined : 'wrapper',
          provider: s.id === 'other' ? 'Gemini' : 'Codex',
          dailyUsage: {
            sessionId: s.id,
            days: [
              {
                day: new Date().setHours(0, 0, 0, 0),
                tokens: s.id === 'child' ? 25 : 5,
                costUSD: s.id === 'child' ? 0.75 : 0.25,
                unpriced: false,
              },
            ],
          },
        })),
        runSheets: { incomplete: false, sheets: [{ coordinatorSessionId: 'lead', markdown }] },
      };
    });
    mount();
    await showTasks();
    fireEvent.change(screen.getByLabelText('Group by'), { target: { value: 'stream' } });
    const usage = screen.getByRole('region', { name: 'Usage' });
    expect(usage.textContent).toContain('35');
    expect(usage.textContent).toContain('$1.25');
    expect(screen.getAllByText('Share layout')).toHaveLength(1);
    expect(screen.getByText('Share layout').closest('article')?.textContent).not.toContain('Archived');
    fireEvent.click(screen.getByText('Needs me · 1'));
    expect(screen.getAllByText(/Fix layout/)).toHaveLength(1);
    fireEvent.click(screen.getByText('Work', { selector: 'button' }));
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'Gemini' } });
    expect(screen.getAllByText('Share layout')).toHaveLength(1);
    expect(usage.textContent).toContain('$0.25');
    fireEvent.click(screen.getByText('Share layout'));
    expect(within(screen.getByRole('dialog')).getByRole('heading', { name: 'Test API' }).textContent).toBe(
      'Test API',
    );
  });

  it('only saves selected local collaborators on confirmation and detects a newer sheet', async () => {
    const board = planningBoard();
    await showTasks();
    fireEvent.click(screen.getByText('Build page'));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByText('Edit assignments'));
    expect(dialog.queryByRole('checkbox', { name: /Same ID elsewhere/ })).toBeNull();
    fireEvent.click(dialog.getByRole('checkbox', { name: /Test API/ }));
    expect(board.assign).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByText('Confirm assignments'));
    await dialog.findByRole('button', { name: /Collaborator · Test API/ });
    expect(board.assign).toHaveBeenCalledWith({
      workspacePath: '/one',
      coordinatorSessionId: 'lead',
      stepId: 'ui',
      sessionIds: ['child', 'other'],
      expected: board.markdown,
    });
    fireEvent.click(dialog.getByText('Edit assignments'));
    fireEvent.click(dialog.getByRole('checkbox', { name: /Test API/ }));
    board.change();
    fireEvent.click(screen.getByText('Refresh'));
    await dialog.findByText(/plan changed/i);
    expect(dialog.queryByText('Confirm assignments')).toBeNull();
    expect(board.assign).toHaveBeenCalledTimes(1);
  });

  it('accepts local drops only and withdraws a pending move on a newer snapshot', async () => {
    const board = planningBoard();
    await showTasks();
    const target = screen.getAllByRole('region', { name: 'verified' })[0];
    const dataTransfer = { setData: vi.fn() };
    fireEvent.drop(target, { dataTransfer });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.dragStart(screen.getByText('Build page'), { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
    expect(screen.getByText('Confirm move')).toBeTruthy();
    board.change();
    fireEvent.click(screen.getByText('Refresh'));
    await screen.findByText(/This plan changed/);
    expect(screen.queryByText('Confirm move')).toBeNull();
    expect(board.move).not.toHaveBeenCalled();
  });

  it('shows a save conflict without retrying or claiming a different lane', async () => {
    const board = planningBoard();
    await showTasks();
    board.change();
    fireEvent.change(screen.getByLabelText('Move Build page'), { target: { value: '2' } });
    fireEvent.click(screen.getByText('Confirm move'));
    await screen.findByText('Plan changed on disk');
    expect(board.move).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Move Build page') as HTMLSelectElement).value).toBe('1');
  });

  it('shows how to populate an empty task board without inventing steps for sessions', async () => {
    mount();
    await showTasks();
    expect(screen.getAllByText(/Add steps to a Planning run sheet/)).toHaveLength(2);
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('shows failed checks once, draws task prerequisites and clears waits only after the last input passes', async () => {
    let gate = 'red';
    let ui = 'built';
    invoke.mockImplementation(async (channel, path, options) => {
      if (channel !== 'sessions:list') return { filePath: null };
      if (path !== '/one') return sessionList(path);
      const markdown = [
        '---',
        'runSheet: {}',
        '---',
        '# Parallel work',
        '```steps',
        'stages: [built, checked]',
        'items:',
        '  - {id: ui, title: Build UI, stage: ' + ui + ', owner: this}',
        '  - {id: api, title: Build API, stage: checked, owner: other}',
        '  - {id: qa, title: Integration tests, dependsOn: [ui, api], owner: child}',
        '```',
        '```ship',
        'repos:',
        '  - repo: Server',
        '    gate: {step: api, result: ' + gate + ', summary: Schema mismatch}',
        '```',
      ].join('\n');
      return {
        success: true,
        sessions: sessionList(path).sessions.map((s) => ({ ...s, hasPendingInteractivePrompt: false })),
        runSheets: options?.includeRunSheets
          ? { sheets: [{ coordinatorSessionId: 'lead', markdown }], incomplete: false }
          : undefined,
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Needs me · 1' }));
    expect(screen.getAllByText(/Schema mismatch/)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Session Map' }));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'Waiting' } });
    expect(screen.getAllByText('Required before')).toHaveLength(2);
    screen.getByText('1 of 4 sessions');
    fireEvent.click(screen.getAllByRole('button', { name: /Integration tests/ })[0]);
    const panel = within(screen.getByRole('dialog'));
    expect(panel.getByText(/Waiting for Build UI, Build API/).textContent).toContain('Build API');
    fireEvent.click(panel.getByRole('button', { name: /Prerequisite · Build API/ }));
    expect(panel.getByRole('heading', { name: 'Test API' }).textContent).toBe('Test API');
    fireEvent.click(panel.getByRole('button', { name: 'Close' }));
    gate = 'green';
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByRole('button', { name: 'Needs me · 0' });
    expect(screen.getAllByText('Required before')).toHaveLength(2);
    ui = 'checked';
    // Refresh stays disabled until the first reload ends, so wait for it to be enabled.
    await waitFor(() => expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('0 of 4 sessions');
    expect(navigateToNotificationSession).not.toHaveBeenCalled();
  });

  it('keeps incomplete plans visible and never resolves missing owners across projects', async () => {
    const markdown = [
      '---',
      'runSheet: {}',
      '---',
      '```steps',
      'stages: [built, checked]',
      'items:',
      '  - {id: build, title: Local build, owner: other, dependsOn: missing}',
      '```',
      '```steps',
      'items: invalid',
      '```',
    ].join('\n');
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      return path === '/two'
        ? {
            ...sessionList(path),
            runSheets: { sheets: [{ coordinatorSessionId: 'lead', markdown }], incomplete: false },
          }
        : sessionList(path);
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    expect(screen.getByRole('alert').textContent).toContain('Incomplete task data for two');
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'Blocked' } });
    expect(screen.getByText('1 of 4 sessions')).toBeTruthy();
    expect(screen.getByText('Same ID elsewhere')).toBeTruthy();
    expect(screen.queryByText('Test API')).toBeNull();
    expect(screen.getAllByText(/Local build .*owner unavailable.*missing/).length).toBeGreaterThan(0);
  });

  it('keeps role assignments across providers, then filters the role by provider', async () => {
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      const list = sessionList(path);
      return {
        ...list,
        sessions: list.sessions.map((s) => ({
          ...s,
          provider: s.id === 'other' ? 'Claude' : s.provider,
          harnessRole: ['other', 'child'].includes(s.id) ? 'Designer' : undefined,
        })),
      };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Agent workload' }));
    const group = () => within(screen.getByRole('heading', { name: /Designer/ }).parentElement!);
    expect(group().getAllByRole('button')).toHaveLength(2);
    expect(screen.getByRole('heading', { name: /Unassigned/ }).textContent).toContain('1 open');
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'Claude' } });
    expect(group().getAllByRole('button')).toHaveLength(1);
    fireEvent.click(group().getByRole('button', { name: /Test API/ }));
    await screen.findByText('No Planning run sheet found for this session.');
    expect(screen.getByRole('dialog').textContent).toContain('Test API');
  });

  it('does not mark a working session as waiting on its own future step and opens the right overview row', async () => {
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      const list = sessionList(path);
      if (path !== '/one') return list;
      const markdown = [
        '---',
        'runSheet: {}',
        '---',
        '# Tasks',
        '```steps',
        'stages: [started, done]',
        'items:',
        '  - {id: plan, owner: other, title: Plan, stage: done}',
        '  - {id: build, owner: other, title: Build, dependsOn: plan}',
        '  - {id: review, owner: other, title: Review, dependsOn: build}',
        '```',
      ].join('\n');
      return { ...list, runSheets: { sheets: [{ coordinatorSessionId: 'lead', markdown }] } };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    const lane = screen.getAllByRole('group', { name: 'In progress' })[0];
    expect(within(lane).getByRole('button', { name: /Test API/ }).textContent).toContain('Build');
    expect(within(lane).getByRole('progressbar').getAttribute('value')).toBe('1');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'Waiting' } });
    screen.getByText('0 of 4 sessions');
    expect(screen.queryAllByRole('button', { name: /Test API/ })).toHaveLength(0);
    expect(screen.queryAllByRole('group', { name: 'In progress' })).toHaveLength(0);
    fireEvent.click(screen.getByText('Clear filters'));
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    fireEvent.click(screen.getByRole('button', { name: /Test API/ }));
    await screen.findByText('No Planning run sheet found for this session.');
    expect(screen.getByRole('dialog').textContent).toContain('Test API');
  });

  it('merges parallel launches and a shared dependency into one selectable diagram', async () => {
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      if (path !== '/one') return { success: true, sessions: [] };
      const sessions = ['lead', 'ui', 'api', 'qa'].map((id) =>
        row(id, id, { workspaceId: path, createdBySessionId: id === 'ui' || id === 'api' ? 'lead' : undefined }),
      );
      const markdown = [
        '---',
        'runSheet: {}',
        '---',
        '# Tasks',
        '```steps',
        'stages: [started, done]',
        'items:',
        '  - {id: a, owner: ui, title: Design}',
        '  - {id: b, owner: api, title: Implement}',
        '  - {id: c, owner: qa, title: Verify, dependsOn: [a,b]}',
        '```',
      ].join('\n');
      return { success: true, sessions, runSheets: { sheets: [{ coordinatorSessionId: 'lead', markdown }] } };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Session Map' }));
    const diagram = within(screen.getByRole('region', { name: 'Connected sessions' }));
    expect(diagram.getAllByRole('button')).toHaveLength(4);
    expect(screen.getAllByText('Required before')).toHaveLength(2);
    expect(screen.getAllByText('Launched')).toHaveLength(2);
    fireEvent.click(diagram.getByRole('button', { name: /^qa,/ }));
    await screen.findByText('No Planning run sheet found for this session.');
    expect(screen.getByRole('dialog').textContent).toContain('Verify');
  });

  it('draws only recorded launches, retaining filtered context outside the totals', async () => {
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Session Map' }));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'Needs me' } });
    screen.getByText('1 of 4 sessions');
    expect(screen.getAllByText('Launched')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Plan release/ }).textContent).toContain('Context');
    expect(screen.queryByText('Test API')).toBeNull();
    expect(screen.queryByText('Same ID elsewhere')).toBeNull();
  });

  // Sessions that live in project one only. Project two returns no sessions.
  const inProjectOne =
    (sessions: object[], extra: object = {}) =>
    async (channel: string, path: string) =>
      channel !== 'sessions:list'
        ? { filePath: null }
        : path === '/one'
          ? { success: true, sessions: sessions.map((s) => ({ workspaceId: '/one', ...s })), ...extra }
          : { success: true, sessions: [] };
  const showWork = async (count: string) => {
    await screen.findByText(count);
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
  };
  const cardTitles = (container: HTMLElement) =>
    within(container)
      .queryAllByRole('button')
      .map((card) => card.getAttribute('aria-label')?.split(',')[0]);
  const lane = (name: string, index: number) => screen.getAllByRole('group', { name })[index];
  const sample = (activity: BoardSession['activity'], meta: object = {}, issues: string[] = []) =>
    ({
      key: 'k',
      project: { name: 'one', path: '/one' },
      meta: { id: 's', title: 'T', provider: 'Codex', ...meta },
      activity,
      tasks: [],
      issues,
      checks: [],
    }) as unknown as BoardSession;

  it.each([
    ['Needs me', { controls: { queuePaused: true } }, [], 'Decisions'],
    ['Running', {}, [], 'In progress'],
    ['Idle', { controls: { queuePaused: true } }, [], 'In progress'],
    ['Idle', {}, ['Failed check'], 'In progress'],
    ['Review', {}, [], 'Review'],
    ['Done', {}, [], 'Done'],
    ['Idle', {}, [], 'Queue'],
    ['Ready', {}, [], 'Queue'],
    ['Unknown', {}, [], 'Unknown'],
  ] as const)('puts a %s session with %j and %j issues in the %s lane', (activity, meta, issues, expected) => {
    expect(laneFor(sample(activity, meta, [...issues]))).toBe(expected);
  });

  it.each([
    ['Permission', 'Approvals'],
    ['Plan', 'Approvals'],
    ['Commit', 'Approvals'],
    ['Question', 'Questions'],
    ['Input', 'Questions'],
  ] as const)('sorts a %s request under %s', (kind, expected) => {
    expect(requestLane(kind)).toBe(expected);
  });

  it('places each session in the lane for its state', async () => {
    mount();
    await showWork('4 of 4 sessions');
    expect(screen.queryAllByRole('group', { name: 'Unknown' })).toHaveLength(0);
    expect(cardTitles(lane('Decisions', 0))).toEqual(['Check layout']);
    expect(cardTitles(lane('In progress', 0))).toEqual(['Test API']);
    expect(cardTitles(lane('Done', 0))).toEqual(['Plan release']);
    expect(cardTitles(lane('Queue', 0))).toEqual([]);
    expect(cardTitles(lane('Review', 0))).toEqual([]);
    expect(cardTitles(lane('Queue', 1))).toEqual(['Same ID elsewhere']);
  });

  it('keeps sessions in an Unknown lane while the running lookup is unavailable', async () => {
    getRunningSessionIds.mockResolvedValue({ success: false });
    mount();
    await showWork('4 of 4 sessions');
    expect(cardTitles(lane('Unknown', 0))).toEqual(['Plan release', 'Test API']);
    expect(cardTitles(lane('Unknown', 1))).toEqual(['Same ID elsewhere']);
    expect(cardTitles(lane('Decisions', 0))).toEqual(['Check layout']);
    expect(cardTitles(lane('Queue', 0))).toEqual([]);
  });

  it('filters Active work, Approvals and Questions by what each session holds', async () => {
    const request = (kind: string) => [{ key: kind, kind, summary: 'Open ' + kind, createdAt: 1000 }];
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      const list = sessionList(path);
      const requests: Record<string, object[]> = { child: request('Permission'), lead: request('Question') };
      return {
        ...list,
        sessions: list.sessions.map((s) =>
          path === '/one' && requests[s.id] ? { ...s, requests: requests[s.id] } : s,
        ),
      };
    });
    mount();
    await showWork('4 of 4 sessions');
    const shown = () =>
      ['Plan release', 'Check layout', 'Test API', 'Same ID elsewhere'].filter(
        (title) => screen.queryAllByRole('button', { name: new RegExp('^' + title) }).length > 0,
      );
    const pick = (value: string) => fireEvent.change(screen.getByLabelText('Status'), { target: { value } });
    pick('Approvals');
    screen.getByText('1 of 4 sessions');
    expect(shown()).toEqual(['Check layout']);
    pick('Questions');
    screen.getByText('1 of 4 sessions');
    expect(shown()).toEqual(['Plan release']);
    pick('Active work');
    screen.getByText('3 of 4 sessions');
    expect(shown()).toEqual(['Check layout', 'Test API', 'Same ID elsewhere']);
  });

  it('keeps the Queue paused warning on a Needs me card and prints spend only when a price was reported', async () => {
    const day = new Date().setHours(0, 0, 0, 0);
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      const list = sessionList(path);
      return {
        ...list,
        sessions: list.sessions.map((s) =>
          s.id === 'child'
            ? {
                ...s,
                controls: { queuePaused: true },
                dailyUsage: { sessionId: 'child', days: [{ day, tokens: 25, costUSD: 0.75, unpriced: false }] },
              }
            : s,
        ),
      };
    });
    mount();
    await showWork('4 of 4 sessions');
    const child = screen.getByRole('button', { name: /^Check layout/ });
    expect(child.textContent).toContain('Needs me');
    expect(child.textContent).toContain('Queue paused');
    expect(child.textContent).toContain('$0.75');
    const unpriced = screen.getByRole('button', { name: /^Test API/ });
    expect(unpriced.textContent).not.toContain('Unknown');
    expect(unpriced.textContent).not.toContain('$');
  });

  it('counts, filters and labels Waiting from one rule, whatever lane the session is in', async () => {
    getRunningSessionIds.mockResolvedValue({ success: true, sessionIds: [] });
    const markdown = [
      '---',
      'runSheet: {}',
      '---',
      '# Tasks',
      '```steps',
      'stages: [started, done]',
      'items:',
      '  - {id: s1, owner: a, title: Build}',
      '  - {id: s2, owner: b, title: Test, dependsOn: s1}',
      '  - {id: s3, owner: c, title: Ship, dependsOn: s1}',
      '```',
    ].join('\n');
    invoke.mockImplementation(
      inProjectOne(
        [row('lead', 'Lead'), row('a', 'Alpha'), row('b', 'Beta'), row('c', 'Gamma', { phase: 'validating' })],
        { runSheets: { sheets: [{ coordinatorSessionId: 'lead', markdown }] } },
      ),
    );
    mount();
    await showWork('4 of 4 sessions');
    // Beta (idle) and Gamma (in review) both wait on Build. Alpha owns Build, so it does not wait.
    expect(screen.getByText(/ waiting · /).textContent).toBe('2 waiting · 0 done');
    screen.getByRole('button', { name: /^Beta, one, Waiting/ });
    screen.getByRole('button', { name: /^Gamma, one, Waiting/ });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'Waiting' } });
    screen.getByText('2 of 4 sessions');
    expect(cardTitles(lane('Queue', 0))).toEqual(['Beta']);
    expect(cardTitles(lane('Review', 0))).toEqual(['Gamma']);
  });

  it('shows how long each session ran, from its creation to its last activity', async () => {
    const start = Date.parse('2026-12-20T10:00:00Z');
    const minute = 60000;
    getRunningSessionIds.mockResolvedValue({ success: true, sessionIds: ['live'] });
    invoke.mockImplementation(
      inProjectOne([
        row('long', 'Long run', { phase: 'complete', createdAt: start, updatedAt: start + 90 * minute }),
        row('short', 'Short run', { createdAt: start, updatedAt: start + 5 * minute }),
        row('instant', 'Instant run', { createdAt: start, updatedAt: start + 10000 }),
        row('recapped', 'Recapped run', {
          createdAt: start,
          updatedAt: start + 90 * minute,
          recap: { updatedAt: start + 30 * minute },
        }),
        row('live', 'Live run', { createdAt: Date.now() - 120 * minute - 1000, updatedAt: start }),
      ]),
    );
    mount();
    await showWork('5 of 5 sessions');
    const elapsed = (title: string) =>
      within(screen.getByRole('button', { name: new RegExp('^' + title) })).getByTitle(
        /Session creation to last activity|Since the session was created/,
      ).textContent;
    expect(elapsed('Long run')).toBe('1.5h');
    expect(elapsed('Short run')).toBe('5m');
    expect(elapsed('Instant run')).toBe('<1m');
    expect(elapsed('Recapped run')).toBe('30m');
    expect(elapsed('Live run')).toBe('2h');
  });

  it('names the project and phase on a card whenever the group header does not', async () => {
    invoke.mockImplementation(async (channel, path) =>
      channel !== 'sessions:list'
        ? { filePath: null }
        : {
            success: true,
            sessions: [{ workspaceId: path, ...row('r', 'Release notes', { phase: path === '/one' ? 'planning' : 'implementing' }) }],
          },
    );
    mount();
    await showWork('2 of 2 sessions');
    const card = (project: string) => screen.getByRole('button', { name: new RegExp('^Release notes, ' + project + ',') });
    expect(card('one').textContent).not.toContain('planning');
    fireEvent.change(screen.getByLabelText('Group by'), { target: { value: 'none' } });
    expect(card('one').textContent).toContain('one / Independent sessions');
    expect(card('one').textContent).toContain('planning');
    expect(card('two').textContent).toContain('two / Independent sessions');
    expect(card('two').textContent).toContain('implementing');
    fireEvent.click(screen.getByRole('button', { name: 'Session Map' }));
    expect(card('one').textContent).toContain('one / Independent sessions');
    expect(card('one').textContent).toContain('planning');
    expect(card('two').textContent).toContain('implementing');
  });

  it('shows the same project initials as the project rail', async () => {
    // The active workspace, /one, joins the rail project in the board's scope.
    mount([{ name: 'nimbalyst-forked', path: '/nf', openedAt: 1 }]);
    await showWork('4 of 4 sessions');
    screen.getByText('NF');
    screen.getByText('ON');
  });

  it('lists the state of each task beside its link in the Session Map connections', async () => {
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      if (path !== '/one') return { success: true, sessions: [] };
      const sessions = ['lead', 'ui', 'api', 'qa'].map((id) =>
        row(id, id, { workspaceId: path, createdBySessionId: id === 'ui' || id === 'api' ? 'lead' : undefined }),
      );
      const markdown = [
        '---',
        'runSheet: {}',
        '---',
        '# Tasks',
        '```steps',
        'stages: [started, done]',
        'items:',
        '  - {id: a, owner: ui, title: Design, stage: done}',
        '  - {id: b, owner: api, title: Implement}',
        '  - {id: c, owner: qa, title: Verify, dependsOn: [a,b]}',
        '```',
      ].join('\n');
      return { success: true, sessions, runSheets: { sheets: [{ coordinatorSessionId: 'lead', markdown }] } };
    });
    mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Session Map' }));
    const links = screen.getByText(/^Connections · /).closest('details')!;
    expect(within(links).getAllByText('Required before').map((link) => link.parentElement!.textContent)).toEqual([
      'DesignAcceptedRequired beforeVerifyWaiting',
      'ImplementPlannedRequired beforeVerifyWaiting',
    ]);
  });

  it('lays the Session Map out once per card-width step, after measuring the pane', async () => {
    const listeners: ((entries: unknown[]) => void)[] = [];
    class FakeObserver {
      constructor(private callback: (entries: unknown[]) => void) {
        listeners.push(callback);
      }
      observe() {
        this.callback([{ contentRect: { width: 900 } }]);
      }
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeObserver);
    const pane = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
    try {
      mount();
      await screen.findByText('4 of 4 sessions');
      layoutRuns.count = 0;
      fireEvent.click(screen.getByRole('button', { name: 'Session Map' }));
      expect(layoutRuns.count).toBe(1);
      for (const width of [905, 910, 915]) {
        act(() => listeners.forEach((callback) => callback([{ contentRect: { width } }])));
      }
      expect(layoutRuns.count).toBe(1);
      act(() => listeners.forEach((callback) => callback([{ contentRect: { width: 600 } }])));
      expect(layoutRuns.count).toBe(2);
    } finally {
      pane.mockRestore();
    }
  });

  it('drops a removed project immediately, even if its previous request finishes last', async () => {
    let finish!: (value: unknown) => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const store = mount();
    act(() => {
      store.set(activeWorkspacePathAtom, '/two');
      store.set(openProjectsAtom, projects.slice(1));
    });
    await screen.findByText('1 of 1 sessions');
    await act(async () => finish(sessionList('/one')));
    expect(screen.queryByText('Check layout')).toBeNull();
    expect(screen.getAllByText('Same ID elsewhere').length).toBeGreaterThan(0);
  });

  it('reads only the active project in single-project mode and clears an obsolete inspector', async () => {
    const store = mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.click(screen.getByRole('button', { name: /Same ID elsewhere/ }));
    await screen.findByText('No Planning run sheet found for this session.');
    invoke.mockClear();
    act(() => store.set(multiProjectModeAtom, false));
    await screen.findByText('3 of 3 sessions');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(invoke.mock.calls.map((c) => c[1])).toEqual(['/one']);
    act(() => store.set(activeWorkspacePathAtom, null));
    expect(screen.getByText('No open projects.').textContent).toContain('No open projects');
    expect(screen.queryByText('Plan release')).toBeNull();
  });

  it('batches bursts for one open project and updates an inspector without resetting the view', async () => {
    const store = mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '/one' } });
    fireEvent.click(screen.getByRole('button', { name: /Check layout/ }));
    await screen.findByText('No Planning run sheet found for this session.');
    const dialog = screen.getByRole('dialog');
    dialog.scrollTop = 90;
    vi.useFakeTimers();
    invoke.mockClear();
    invoke.mockResolvedValueOnce({
      success: true,
      sessions: [row('child', 'Layout cleared', { workspaceId: '/one' })],
    });
    for (const workspacePath of ['/closed', '/one', '/one']) store.set(sessionListChangeAtom, { workspacePath });
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(invoke.mock.calls.filter(([channel]) => channel === 'sessions:list').map((c) => c[1])).toEqual([
      '/one',
    ]);
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog.scrollTop).toBe(90);
    expect(dialog.textContent).toContain('Layout cleared');
    expect(dialog.textContent).toContain('Running');
    expect(screen.getByText('1 of 2 sessions').textContent).toContain('1 of 2');
    expect(screen.getByRole('button', { name: 'Work' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('serializes a later event behind a slow read and never reopens an archived selection', async () => {
    const store = mount();
    await screen.findByText('4 of 4 sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    fireEvent.click(screen.getByRole('button', { name: /Test API/ }));
    await screen.findByText('No Planning run sheet found for this session.');
    vi.useFakeTimers();
    invoke.mockClear();
    let release!: (value: unknown) => void;
    let reads = 0;
    invoke.mockImplementation(async (channel, path) => {
      if (channel !== 'sessions:list') return { filePath: null };
      if (++reads === 1)
        return new Promise((resolve) => {
          release = resolve;
        });
      if (reads === 2) return { success: true, sessions: [] };
      return sessionList(path);
    });
    store.set(sessionListChangeAtom, { sessionId: 'other' });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(reads).toBe(1);
    store.set(sessionListChangeAtom, { workspacePath: '/one' });
    store.set(sessionListChangeAtom, { workspacePath: '/one' });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(reads).toBe(1);
    await act(async () => {
      release(sessionList('/one'));
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(reads).toBe(2);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/selected session is no longer available/).textContent).toContain('Dismiss');
    store.set(sessionListChangeAtom, { workspacePath: '/one' });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(screen.getByRole('button', { name: /Test API/ }).textContent).toContain('Test API');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('recovers missed events, pauses hidden work and stops timers and subscriptions on unmount', async () => {
    vi.useFakeTimers();
    const store = mount();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText('4 of 4 sessions').textContent).toContain('4 of 4');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      invoke.mockClear();
      document.dispatchEvent(new Event('visibilitychange'));
      store.set(sessionListChangeAtom, { workspacePath: '/one' });
      await act(async () => vi.advanceTimersByTimeAsync(61000));
      expect(invoke).not.toHaveBeenCalled();
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(invoke).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(31000));
      expect(invoke).toHaveBeenCalledTimes(4);
      cleanup();
      store.set(sessionListChangeAtom, { workspacePath: '/one' });
      window.dispatchEvent(new Event('focus'));
      await act(async () => vi.advanceTimersByTimeAsync(61000));
      expect(invoke).toHaveBeenCalledTimes(4);
    } finally {
      visibility.mockRestore();
    }
  });

  it('isolates a failed background read and recovers without clicking Refresh', async () => {
    vi.useFakeTimers();
    const store = mount();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    invoke.mockRejectedValueOnce(new Error('temporary disconnect'));
    store.set(sessionListChangeAtom, { workspacePath: '/two' });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(screen.getByRole('alert').textContent).toContain('two');
    expect(screen.getByText('3 of 3 sessions').textContent).toContain('3 of 3');
    await act(async () => vi.advanceTimersByTimeAsync(31000));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('4 of 4 sessions').textContent).toContain('4 of 4');
  });

  it('distinguishes failed reads and unavailable running state from empty results and retries', async () => {
    invoke.mockRejectedValueOnce(new Error('unavailable'));
    getRunningSessionIds.mockRejectedValueOnce(new Error('offline'));
    mount();
    await screen.findByText('1 of 1 sessions');
    expect(screen.getByRole('alert').textContent).toContain('one');
    expect(screen.getByRole('alert').textContent).toContain('Running status unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('4 of 4 sessions');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
