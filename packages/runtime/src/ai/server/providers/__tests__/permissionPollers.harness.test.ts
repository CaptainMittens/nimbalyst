// @vitest-environment node
/**
 * The provider pollers read answers back from the session log. An agent can
 * write those rows, so a harness "ask" must ignore them and wait for a person.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const list = vi.hoisted(() => vi.fn());

vi.mock('electron', async () => ({
  app: { ...(await import('../../../../../../electron/test-stubs/privateUserData')).testApp, isPackaged: false },
}));

import { AgentMessagesRepository } from '../../../../storage/repositories/AgentMessagesRepository';
import { ClaudeCodeProvider } from '../ClaudeCodeProvider';
import { BaseAgentProvider } from '../BaseAgentProvider';
import { ProviderPermissionMixin, type PermissionDecision } from '../ProviderPermissionMixin';

const RID = 'harness-request';
const SESSION = 'session-1';
type RowType = 'nimbalyst_tool_result' | 'permission_response';
type Reason = 'harness-ask' | undefined;

const rows: Array<{ content: string }> = [];

function writeAgentRow(requestId: string, type: RowType) {
  const body = type === 'nimbalyst_tool_result'
    ? { type, tool_use_id: requestId, result: { decision: 'allow', scope: 'once' } }
    : { type, requestId, decision: 'allow', scope: 'once' };
  rows.push({ content: JSON.stringify(body) });
}

/** Put a pending prompt into a provider's permission map, with or without a reason. */
function startPending(permissions: ProviderPermissionMixin, requestId: string, reason: Reason) {
  const state = { settled: false };
  permissions.pendingToolPermissions.set(requestId, {
    resolve: (_decision: PermissionDecision) => { state.settled = true; },
    reject: () => { state.settled = true; },
    request: reason ? { requiresUserDecision: reason } : {},
  });
  return state;
}

/** A Base provider without the heavy start-up: only the poller and its two fields. */
function makeBase(): BaseAgentProvider {
  const base = Object.create(BaseAgentProvider.prototype) as any;
  base.permissions = new ProviderPermissionMixin();
  base.logSecurity = vi.fn();
  return base;
}

const pollerFor = (cls: 'ClaudeCodeProvider' | 'BaseAgentProvider') => {
  const provider: any = cls === 'ClaudeCodeProvider' ? new ClaudeCodeProvider() : makeBase();
  return {
    provider,
    /** Start a poll for a request and return its settled flag. */
    poll(requestId: string, reason: Reason) {
      const state = startPending(provider.permissions, requestId, reason);
      const abort = new AbortController();
      void provider.pollForPermissionResponse(SESSION, requestId, abort.signal);
      return { state, stop: () => abort.abort() };
    },
  };
};

const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

beforeEach(() => {
  rows.length = 0;
  list.mockReset();
  list.mockImplementation(async () => rows);
  // The shared test setup loads BaseAgentProvider before this file runs, so a vi.mock of the
  // repository would reach only providers that load later. Swap the repository's store instead:
  // every provider reads the same repository object, so this works in any load order.
  AgentMessagesRepository.setStore({ create: async () => {}, list });
});

describe('provider pollers and a harness-ask', () => {
  it.each([
    ['ClaudeCodeProvider', 'nimbalyst_tool_result'],
    ['ClaudeCodeProvider', 'permission_response'],
    ['BaseAgentProvider', 'nimbalyst_tool_result'],
    ['BaseAgentProvider', 'permission_response'],
  ] as const)('the %s poller ignores a %s row for a harness-ask', async (cls, type) => {
    const { poll } = pollerFor(cls);
    writeAgentRow('normal-request', type);
    writeAgentRow(RID, type);

    // Control: the same row type still answers a normal prompt.
    const normal = poll('normal-request', undefined);
    await vi.waitFor(() => expect(normal.state.settled).toBe(true));

    const callsBefore = list.mock.calls.length;
    const harness = poll(RID, 'harness-ask');
    await vi.waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(callsBefore));
    await tick();
    expect(harness.state.settled).toBe(false);
    harness.stop();
  });

  it('ClaudeCodeProvider.getPendingPromptReason returns harness-ask for a pending harness ask', () => {
    const claude: any = new ClaudeCodeProvider();
    startPending(claude.permissions, RID, 'harness-ask');
    startPending(claude.permissions, 'normal-request', undefined);
    expect(claude.getPendingPromptReason(RID)).toBe('harness-ask');
    expect(claude.getPendingPromptReason('normal-request')).toBeUndefined();
    expect(claude.getPendingPromptReason('unknown-request')).toBeUndefined();
  });
});
