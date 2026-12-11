// @vitest-environment node
/**
 * A harness "ask" can only be answered by a person. These tests prove that a
 * saved approval, allow-all mode, and a row an agent can write never answer it,
 * and that a person's "always" is stored as "once".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolPermissionService } from '../ToolPermissionService';

const rows: Array<{ content: string }> = [];
const list = vi.hoisted(() => vi.fn());

vi.mock('../../../../storage/repositories/AgentMessagesRepository', () => ({
  // The poller reads the newest rows with `listTail`.
  AgentMessagesRepository: { listTail: list },
}));

const RID = 'harness-request';
const PATTERN = 'Edit';

type Mode = 'ask' | 'allow-all';

function makeService(mode: Mode = 'ask', savedApproval = false, mockPoller = true) {
  const patternSaver = vi.fn(async () => {});
  const emit = vi.fn();
  const service = new ToolPermissionService({
    trustChecker: () => ({ trusted: true, mode }),
    patternSaver,
    patternChecker: async () => savedApproval,
    emit,
  });
  if (mockPoller) vi.spyOn(service as any, 'pollForPermissionResponse').mockResolvedValue(undefined);
  return { service, patternSaver, emit };
}

/** Ask for permission and report whether the promise has settled yet. */
function ask(service: ToolPermissionService, requiresUserDecision?: 'harness-ask', requestId = RID) {
  const state = { settled: false };
  const promise = service.requestToolPermission({
    requestId, sessionId: 'session', workspacePath: '/fixture', permissionsPath: '/fixture',
    toolName: 'Edit', toolInput: { file_path: '/fixture/a.txt' }, pattern: PATTERN,
    patternDisplayName: 'Edit', toolDescription: 'Edit a file', isDestructive: true,
    signal: new AbortController().signal, requiresUserDecision,
  });
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return { promise, state };
}

/** Let queued work and the first poll run. */
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

function writeAgentRow(requestId: string, type: 'nimbalyst_tool_result' | 'permission_response') {
  const body = type === 'nimbalyst_tool_result'
    ? { type, tool_use_id: requestId, result: { decision: 'allow', scope: 'once' } }
    : { type, requestId, decision: 'allow', scope: 'once' };
  rows.push({ content: JSON.stringify(body) });
}

beforeEach(() => {
  rows.length = 0;
  list.mockReset();
  list.mockImplementation(async () => rows);
});

describe('harness-ask in ToolPermissionService', () => {
  it.each(['saved Session approval', 'saved Always approval', 'allow-all'])(
    'a %s leaves a harness-ask pending',
    async (kind) => {
      const { service } = makeService(kind === 'allow-all' ? 'allow-all' : 'ask', kind === 'saved Always approval');
      if (kind === 'saved Session approval') service.getSessionApprovedPatterns().add(PATTERN);

      const normal = ask(service, undefined, 'normal-request');
      await tick();
      // Control: the same setup answers a normal prompt by itself.
      expect(normal.state.settled).toBe(true);

      const harness = ask(service, 'harness-ask');
      await tick();
      expect(service.getPendingReason(RID)).toBe('harness-ask');
      expect(harness.state.settled).toBe(false);
      service.resolvePermission(RID, { decision: 'deny', scope: 'once' });
      await harness.promise;
    },
  );

  it('a human answer of scope always is stored as once', async () => {
    const { service, patternSaver, emit } = makeService();
    const harness = ask(service, 'harness-ask');
    await vi.waitFor(() => expect(service.hasPendingPermissions()).toBe(true));
    service.resolvePermission(RID, { decision: 'allow', scope: 'always' });
    expect(await harness.promise).toEqual({ decision: 'allow', scope: 'once' });
    expect(patternSaver).not.toHaveBeenCalled();
    expect(service.getSessionApprovedPatterns().size).toBe(0);
    expect(emit).toHaveBeenCalledWith('toolPermission:resolved', expect.objectContaining({ response: { decision: 'allow', scope: 'once' } }));
  });

  it('the prompt card of a harness-ask carries suppressAlwaysAllowRule, and a normal one does not', async () => {
    const { service, emit } = makeService();
    const pendingRequest = (id: string) =>
      emit.mock.calls.find(([event, payload]) => event === 'toolPermission:pending' && payload.requestId === id)?.[1].request;

    const normal = ask(service, undefined, 'normal-request');
    await vi.waitFor(() => expect(pendingRequest('normal-request')).toBeDefined());
    expect(pendingRequest('normal-request')).not.toHaveProperty('suppressAlwaysAllowRule');
    service.resolvePermission('normal-request', { decision: 'deny', scope: 'once' });
    await normal.promise;

    const harness = ask(service, 'harness-ask');
    await vi.waitFor(() => expect(pendingRequest(RID)).toBeDefined());
    expect(pendingRequest(RID)).toMatchObject({ suppressAlwaysAllowRule: true, requiresUserDecision: 'harness-ask' });
    service.resolvePermission(RID, { decision: 'deny', scope: 'once' });
    await harness.promise;
  });

  it('getPendingReason returns harness-ask', async () => {
    const { service } = makeService();
    const harness = ask(service, 'harness-ask');
    await vi.waitFor(() => expect(service.hasPendingPermissions()).toBe(true));
    expect(service.getPendingReason(RID)).toBe('harness-ask');
    expect(service.getPendingReason('unknown-request')).toBeUndefined();
    service.resolvePermission(RID, { decision: 'deny', scope: 'once' });
    await harness.promise;
    expect(service.getPendingReason(RID)).toBeUndefined();
  });

  it.each(['nimbalyst_tool_result', 'permission_response'] as const)(
    'the service poller ignores a %s row for a harness-ask',
    async (type) => {
      const { service } = makeService('ask', false, false);
      writeAgentRow('normal-request', type);
      writeAgentRow(RID, type);

      // Control: the poller still accepts this row type for a normal prompt.
      const normal = ask(service, undefined, 'normal-request');
      await vi.waitFor(() => expect(normal.state.settled).toBe(true));

      const callsBefore = list.mock.calls.length;
      const harness = ask(service, 'harness-ask');
      await vi.waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(callsBefore));
      await tick();
      expect(harness.state.settled).toBe(false);
      service.rejectPermission(RID, new Error('test cleanup'));
      await harness.promise.catch(() => {});
    },
  );
});
