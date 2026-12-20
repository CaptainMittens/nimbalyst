import React from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import { useCommandCenterRequest } from '../useCommandCenterRequest';
import { openRequestRows } from '../../../../shared/commandCenterRequests';
import { commandCenterRequestAtom } from '../../../store/atoms/commandCenterRequest';
import { errorNotificationService } from '../../../services/ErrorNotificationService';

vi.mock('../../../services/ErrorNotificationService', () => ({
  errorNotificationService: { showWarning: vi.fn() },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function setup() {
  vi.useFakeTimers();
  const store = createStore();
  const scrollToMessage = vi.fn();
  const panel = { current: { scrollToMessage } };
  const request = { workspacePath: '/one', sessionId: 'same', expiresAt: Date.now() + 30000 };
  store.set(commandCenterRequestAtom, request);
  const session = {
    id: 'same',
    workspacePath: '/one',
    forkHistory: [{ type: 'user_message' }],
    messages: [
      { type: 'user_message' },
      { type: 'tool_call', toolCall: { toolName: 'ToolPermission', providerToolCallId: 'target' } },
      { type: 'tool_call', toolCall: { toolName: 'Read' } },
      { type: 'assistant_message' },
    ],
  } as SessionData;
  const { rerender } = renderHook(
    (data: SessionData) => useCommandCenterRequest(data.workspacePath!, 'same', data, panel),
    {
      initialProps: { ...session, workspacePath: '/two' } as SessionData,
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    },
  );
  return { store, rerender, session, scrollToMessage };
}

it('jumps once to the enclosing row and tool ID in the right project, including inherited rows', () => {
  const { store, session, rerender, scrollToMessage } = setup();
  act(() => vi.advanceTimersByTime(100));
  expect(scrollToMessage).not.toHaveBeenCalled();
  rerender(session);
  act(() => vi.advanceTimersByTime(100));
  expect(scrollToMessage).toHaveBeenCalledWith(4, 'target');
  expect(store.get(commandCenterRequestAtom)).toBeNull();
  rerender({ ...session });
  act(() => vi.advanceTimersByTime(100));
  expect(scrollToMessage).toHaveBeenCalledTimes(1);
});

it('targets an older permission inside a group even with a newer open sibling', () => {
  const { store, session, rerender, scrollToMessage } = setup();
  session.messages[2] = {
    ...session.messages[1],
    toolCall: { ...session.messages[1].toolCall!, providerToolCallId: 'newer' },
  };
  const [newer, older] = Array.from(openRequestRows(session.messages));
  expect(newer.key).not.toBe(older.key);
  act(() => {
    store.set(commandCenterRequestAtom, { ...store.get(commandCenterRequestAtom)!, requestKey: older.key });
  });
  rerender(session);
  act(() => vi.advanceTimersByTime(100));
  expect(scrollToMessage).toHaveBeenCalledWith(4, 'target');
});

it('never substitutes another request when the specified card closes or its ID is reused', () => {
  const { store, session, rerender, scrollToMessage } = setup();
  const [older] = Array.from(openRequestRows(session.messages));
  act(() => {
    store.set(commandCenterRequestAtom, { ...store.get(commandCenterRequestAtom)!, requestKey: older.key });
  });
  rerender(session);
  rerender({
    ...session,
    messages: [
      { ...session.messages[1], createdAt: new Date(2000) },
      { ...session.messages[1], toolCall: { ...session.messages[1].toolCall!, providerToolCallId: 'other' } },
    ],
  });
  act(() => vi.advanceTimersByTime(4100));
  expect(scrollToMessage).not.toHaveBeenCalled();
  expect(errorNotificationService.showWarning).toHaveBeenCalledOnce();
});

it('keeps unanswered cards across automated sends and drops settled and inherited requests', () => {
  const call = (id: string, toolName: string, props = {}) => ({
    type: 'tool_call',
    toolCall: { toolName, providerToolCallId: id, status: 'running', ...props },
  });
  const messages = [
    call('commit', 'mcp__nimbalyst__developer_git_commit_proposal'),
    { type: 'user_message', promptActor: 'agent' },
    call('input', 'PromptForUserInput'),
    { type: 'user_message', promptOrigin: 'interactive-question' },
    call('plan', 'ExitPlanMode'),
    call('resolved', 'ToolPermission', { arguments: { requestId: 'answered' } }),
    call('bad', 'AskUserQuestion', { status: 'error' }),
    { ...call('old', 'AskUserQuestion'), inheritedFrom: 'parent' },
    {
      type: 'interactive_prompt',
      interactivePrompt: { promptType: 'permission_request', status: 'pending', requestId: 'live' },
    },
  ] as SessionData['messages'];
  expect(Array.from(openRequestRows(messages, ['answered']), (r) => r.kind)).toEqual([
    'Permission',
    'Plan',
    'Input',
    'Commit',
  ]);
});

it('does not scroll to a request answered while the transcript loads', () => {
  const { session, rerender, scrollToMessage } = setup();
  rerender(session);
  rerender({ ...session, messages: [session.messages[0]] });
  act(() => vi.advanceTimersByTime(4100));
  expect(scrollToMessage).not.toHaveBeenCalled();
  expect(errorNotificationService.showWarning).toHaveBeenCalledOnce();
});
