// @vitest-environment node
/**
 * The canUseTool handler of ClaudeCodeProvider asks the harness gate before anything else.
 * A harness deny ends the call. A harness ask reaches the permission service with the reason
 * 'harness-ask', which is the one value every human-only rule reads. These tests run the real
 * handler and the real permission service; only the gate and the session store are fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', async () => ({
  app: { ...(await import('../../../../../../../electron/test-stubs/privateUserData')).testApp, isPackaged: false },
}));
vi.mock('../../../harness/getSessionHarness', () => ({ getSessionHarness: vi.fn() }));

import { getSessionHarness } from '../../../harness/getSessionHarness';
import { setHarnessGate, type HarnessDecision, type HarnessGate } from '../../../harness/HarnessGate';
import type { HarnessStack } from '../../../harness/harnessStack';
import { BaseAgentProvider } from '../../BaseAgentProvider';
import { ClaudeCodeProvider } from '../../ClaudeCodeProvider';
import { INTERNAL_MCP_TOOLS } from '../toolPolicy';

const ONE_LAYER: HarnessStack = {
  layers: [{ source: 'session', path: '/proj/a.harness', sha256: 'x', text: 'harness: demo\nversion: 1\n' }],
};
const EMPTY_STACK: HarnessStack = { layers: [] };
const RM = { command: 'rm -rf build' };
const LS = { command: 'ls' };

/** The SDK sends decisionReasonType 'hook' when a PreToolUse hook asked, which is what a harness ask does. */
const hookOptions = () => ({ signal: new AbortController().signal, decisionReasonType: 'hook' });
const plainOptions = () => ({ signal: new AbortController().signal });

const decide = vi.fn<(...args: unknown[]) => Promise<HarnessDecision>>();
const gate = {
  deny: (ruleId: string) => decide.mockResolvedValue({ kind: 'deny', ruleId, reason: `why ${ruleId}` }),
  ask: () => decide.mockResolvedValue({ kind: 'ask', ruleId: 'confirm-ls', reason: 'a person must confirm' }),
  none: () => decide.mockResolvedValue({ kind: 'no-decision' }),
};

/**
 * Builds a real provider with its real permission service and the real canUseTool handler.
 *
 * Args:
 *     sessionId::string | null
 *         The session of the handler (null means the handler has none).
 *
 * Returns:
 *     object
 *         `canUse` (the handler), `service`, `requestSpy` (a pass-through spy on the service),
 *         `rows` (every transcript row the provider logged) and `resolveImmediate` (a spy).
 */
function setup(sessionId: string | null = 'session-1') {
  const provider = new ClaudeCodeProvider();
  const service = (provider as any).permissionService;
  vi.spyOn(service, 'pollForPermissionResponse').mockResolvedValue(undefined);
  const requestSpy = vi.spyOn(service, 'requestToolPermission') as unknown as { mock: { calls: any[][] } };
  const rows: any[] = [];
  vi.spyOn(provider as any, 'logAgentMessage').mockImplementation(async (...args: unknown[]) => {
    rows.push(JSON.parse(args[3] as string));
  });
  const resolveImmediate = vi.spyOn(provider as any, 'resolveImmediateToolDecision');
  const canUse = (provider as any).createCanUseToolHandler(sessionId ?? undefined, '/proj', '/proj') as (
    toolName: string, input: unknown, options: unknown,
  ) => Promise<{ behavior: string; message?: string }>;
  return { canUse, service, requestSpy, rows, resolveImmediate };
}

/** Waits until the service holds one waiting prompt and gives its request id. */
async function waitForPrompt(requestSpy: { mock: { calls: any[][] } }): Promise<string> {
  await vi.waitFor(() => expect(requestSpy.mock.calls.length).toBe(1));
  return requestSpy.mock.calls[0][0].requestId;
}

beforeEach(() => {
  decide.mockReset();
  setHarnessGate({ decide } as unknown as HarnessGate);
  BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'ask' }) as any);
  ClaudeCodeProvider.setClaudeSettingsPatternSaver(async () => {});
  ClaudeCodeProvider.setClaudeSettingsPatternChecker(async () => false);
});

afterEach(() => {
  setHarnessGate(null);
  BaseAgentProvider.setTrustChecker(null);
  ClaudeCodeProvider.setClaudeSettingsPatternSaver(null);
  ClaudeCodeProvider.setClaudeSettingsPatternChecker(null);
  vi.mocked(getSessionHarness).mockReset();
  vi.restoreAllMocks();
});

describe('canUseTool and the harness gate', () => {
  it('a harness deny returns before resolveImmediateToolDecision', async () => {
    gate.deny('no-rm');
    const { canUse, resolveImmediate, requestSpy } = setup();
    const result = await canUse('Bash', RM, plainOptions());
    expect(result).toMatchObject({ behavior: 'deny' });
    expect(result.message).toBe('Harness rule no-rm: why no-rm');
    expect(resolveImmediate).not.toHaveBeenCalled();
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('asks the gate with the provider, the tool call and the workspace folder', async () => {
    gate.deny('no-rm');
    const { canUse } = setup();
    await canUse('Bash', RM, plainOptions());
    expect(decide).toHaveBeenCalledWith({
      sessionId: 'session-1', provider: 'claude-code', toolName: 'Bash', toolInput: RM, cwd: '/proj', harnessed: false,
    });
  });

  it('a harness ask reaches the service with harness-ask, even when the SDK says "hook"', async () => {
    gate.ask();
    const { canUse, service, requestSpy, rows } = setup();
    const pending = canUse('Bash', LS, hookOptions());
    const requestId = await waitForPrompt(requestSpy);

    // (i) the service gets the reason, and (ii) the card hides "Always allow"
    expect(requestSpy).toHaveBeenCalledWith(expect.objectContaining({ requiresUserDecision: 'harness-ask', suppressAlwaysAllowRule: true }));
    const card = rows.find((row) => row.name === 'ToolPermission');
    expect(card.input).toMatchObject({ requestId, suppressAlwaysAllowRule: true });
    // (iii) the waiting prompt carries the reason, so the human-only pollers apply
    expect(service.getPendingReason(requestId)).toBe('harness-ask');

    service.resolvePermission(requestId, { decision: 'deny', scope: 'once' });
    expect(await pending).toMatchObject({ behavior: 'deny' });
  });

  it('a normal prompt keeps "Always allow" and has no human-only reason (control)', async () => {
    gate.none();
    const { canUse, service, requestSpy, rows } = setup();
    const pending = canUse('Bash', LS, plainOptions());
    const requestId = await waitForPrompt(requestSpy);
    expect((requestSpy.mock.calls[0][0] as any).requiresUserDecision).toBeUndefined();
    expect(rows.find((row) => row.name === 'ToolPermission').input).not.toHaveProperty('suppressAlwaysAllowRule');
    expect(service.getPendingReason(requestId)).toBeUndefined();
    service.resolvePermission(requestId, { decision: 'deny', scope: 'once' });
    await pending;
  });

  it.each([
    ['a compound Bash command whose parts are approved', 'Bash', { command: 'ls && touch /tmp/probe' }, 'allow-all'],
    ['a file tool in allow-all mode', 'Edit', { file_path: '/proj/a.txt' }, 'allow-all'],
    ['any tool in bypass-all mode', 'Bash', LS, 'bypass-all'],
    ['an internal Nimbalyst tool', INTERNAL_MCP_TOOLS[0], {}, 'ask'],
  ] as const)('no shortcut answers a harness ask: %s', async (_label, toolName, input, mode) => {
    gate.ask();
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode }) as any);
    const { canUse, service, requestSpy } = setup();
    service.getSessionApprovedPatterns().add('Bash(ls:*)').add('Bash(touch:*)');
    const pending = canUse(toolName, input, plainOptions());
    const requestId = await waitForPrompt(requestSpy);
    expect(requestSpy).toHaveBeenCalledWith(expect.objectContaining({ toolInput: input, requiresUserDecision: 'harness-ask' }));
    service.resolvePermission(requestId, { decision: 'deny', scope: 'once' });
    expect(await pending).toMatchObject({ behavior: 'deny' });
  });

  it('no-decision falls through to resolveImmediateToolDecision', async () => {
    gate.none();
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'bypass-all' }) as any);
    const { canUse, resolveImmediate, requestSpy } = setup();
    expect(await canUse('Bash', LS, plainOptions())).toMatchObject({ behavior: 'allow' });
    expect(resolveImmediate).toHaveBeenCalled();
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('with no gate set, a non-empty stack gives deny harness:error before resolveImmediateToolDecision', async () => {
    setHarnessGate(null);
    vi.mocked(getSessionHarness).mockResolvedValue(ONE_LAYER);
    const { canUse, resolveImmediate } = setup();
    const result = await canUse('Bash', LS, plainOptions());
    expect(result).toMatchObject({ behavior: 'deny' });
    expect(result.message).toContain('harness:error');
    expect(resolveImmediate).not.toHaveBeenCalled();
  });

  it('with no gate set, an empty stack falls through', async () => {
    setHarnessGate(null);
    vi.mocked(getSessionHarness).mockResolvedValue(EMPTY_STACK);
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'bypass-all' }) as any);
    const { canUse, resolveImmediate } = setup();
    expect(await canUse('Bash', LS, plainOptions())).toMatchObject({ behavior: 'allow' });
    expect(resolveImmediate).toHaveBeenCalled();
  });

  it('with no sessionId, the gate and the stack are never asked', async () => {
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'bypass-all' }) as any);
    const { canUse, resolveImmediate } = setup(null);
    expect(await canUse('Bash', LS, plainOptions())).toMatchObject({ behavior: 'allow' });
    expect(decide).not.toHaveBeenCalled();
    expect(getSessionHarness).not.toHaveBeenCalled();
    expect(resolveImmediate).toHaveBeenCalled();
  });
});
