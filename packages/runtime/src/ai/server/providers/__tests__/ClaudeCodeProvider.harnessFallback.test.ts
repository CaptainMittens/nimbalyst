// @vitest-environment node
/**
 * A harnessed session never uses the provider's own fallback prompt, because that prompt
 * cannot keep a harness "ask" human-only. These tests go through the real canUseTool
 * handler of ClaudeCodeProvider (with no permission service, so it takes the fallback path)
 * and through the Grok provider, the other caller of the fallback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', async () => ({
  app: { ...(await import('../../../../../../electron/test-stubs/privateUserData')).testApp, isPackaged: false },
}));
vi.mock('../../harness/getSessionHarness', () => ({ getSessionHarness: vi.fn() }));

import { ClaudeCodeProvider } from '../ClaudeCodeProvider';
import { GrokBuildProvider } from '../GrokBuildProvider';
import { BaseAgentProvider } from '../BaseAgentProvider';
import { getSessionHarness } from '../../harness/getSessionHarness';
import type { HarnessStack } from '../../harness/harnessStack';

const ONE_LAYER: HarnessStack = {
  layers: [{ source: 'session', path: '/proj/a.harness', sha256: 'x', text: 'harness: demo\nversion: 1\n' }],
};
const EMPTY_STACK: HarnessStack = { layers: [] };

/**
 * Builds a ClaudeCodeProvider whose canUseTool handler takes the fallback prompt.
 *
 * Returns:
 *     object
 *         `canUseTool` (the real handler), `provider`, and the `logAgentMessage` spy.
 */
function fallbackProvider() {
  const provider = new ClaudeCodeProvider();
  (provider as any).permissionService = null;
  const log = vi.spyOn(provider as any, 'logAgentMessage').mockResolvedValue(undefined);
  vi.spyOn(provider as any, 'pollForPermissionResponse').mockResolvedValue(undefined);
  const canUseTool = (provider as any).createCanUseToolHandler('session-1', '/proj', '/proj');
  return { provider, log, canUseTool };
}

const callBash = (canUseTool: any) =>
  canUseTool('Bash', { command: 'npm test' }, { signal: new AbortController().signal });

beforeEach(() => {
  BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'ask' }) as any);
  BaseAgentProvider.setPermissionPatternChecker(async () => false);
});

afterEach(() => {
  BaseAgentProvider.setTrustChecker(null);
  BaseAgentProvider.setPermissionPatternChecker(null);
  vi.mocked(getSessionHarness).mockReset();
  vi.restoreAllMocks();
});

describe('ClaudeCodeProvider fallback prompt and a harnessed session', () => {
  it('denies with harness:error through canUseTool when the session has a harness stack', async () => {
    vi.mocked(getSessionHarness).mockResolvedValue(ONE_LAYER);
    const { provider, log, canUseTool } = fallbackProvider();
    const result = await callBash(canUseTool);
    expect(result).toMatchObject({ behavior: 'deny' });
    expect(result.message).toContain('harness:error');
    expect(getSessionHarness).toHaveBeenCalledWith('session-1');
    expect(log).not.toHaveBeenCalled();
    expect((provider as any).permissions.pendingToolPermissions.size).toBe(0);
  });

  it('denies when the harness stack cannot be read (fail closed)', async () => {
    vi.mocked(getSessionHarness).mockRejectedValue(new Error('store is down'));
    const { canUseTool } = fallbackProvider();
    const result = await callBash(canUseTool);
    expect(result).toMatchObject({ behavior: 'deny' });
    expect(result.message).toContain('harness:error');
  });

  it('still opens the fallback prompt when the stack is empty', async () => {
    vi.mocked(getSessionHarness).mockResolvedValue(EMPTY_STACK);
    const { provider, canUseTool } = fallbackProvider();
    const pending = callBash(canUseTool);
    await vi.waitFor(() => expect((provider as any).permissions.pendingToolPermissions.size).toBe(1));
    const [entry] = (provider as any).permissions.pendingToolPermissions.values();
    entry.resolve({ decision: 'allow', scope: 'once' });
    expect(await pending).toMatchObject({ behavior: 'allow' });
  });
});

describe('GrokBuildProvider fallback prompt and a harnessed session', () => {
  it('denies with harness:error when the session has a harness stack, and opens no prompt', async () => {
    vi.mocked(getSessionHarness).mockResolvedValue(ONE_LAYER);
    const provider = new GrokBuildProvider();
    const emit = vi.fn();
    (provider as any).emit = emit;
    (provider as any).logAgentMessage = vi.fn(async () => {});
    const handler = (provider as any).protocol.onPermissionRequest as (request: unknown) => Promise<unknown>;
    const decision = await handler({
      requestId: 'call-1',
      sessionId: 'grok-session',
      nimbalystSessionId: 'nimbalyst-session',
      workspacePath: '/proj',
      toolName: 'Bash',
      providerToolName: 'run_terminal_command',
      toolTitle: 'Execute `npm test`',
      toolKind: 'execute',
      toolInput: { command: 'npm test' },
      toolCall: { toolCallId: 'call-1', kind: 'execute', title: 'Execute `npm test`' },
      options: [],
      signal: new AbortController().signal,
    });
    expect(decision).toEqual({ decision: 'deny', scope: 'once' });
    expect(getSessionHarness).toHaveBeenCalledWith('nimbalyst-session');
    expect(emit).not.toHaveBeenCalled();
  });
});
