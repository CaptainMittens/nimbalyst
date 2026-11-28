// @vitest-environment node
/**
 * The Claude Code PreToolUse hook asks the harness gate first. A harness deny or ask
 * comes back as the hook answer. No decision lets the old hook logic run.
 */
import { createHash } from 'crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initShellParserFromPackages } from '@nimbalyst/extension-sdk/harness/node';
import { AgentToolHooks } from '../AgentToolHooks';
import { agentToolActivity } from '../../agentToolActivity';
import { HarnessGate, setHarnessGate, type HarnessInput } from '../../harness/HarnessGate';
import type { HarnessStack } from '../../harness/harnessStack';
import { getSessionHarness } from '../../harness/getSessionHarness';
import { claudeShellPre } from '../../claudeShellTracking';

vi.mock('../../harness/getSessionHarness', () => ({ getSessionHarness: vi.fn() }));
vi.mock('../../claudeShellTracking', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../claudeShellTracking')>()),
  claudeShellPre: vi.fn(async () => undefined),
}));

const SESSION = 'harness-hook-session';
const signal = new AbortController().signal;
const OPTS = { signal };
const RM = { tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, cwd: '/w' };
const LS = { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/w' };

/**
 * Builds one stack layer from a rule list. JSON is valid YAML, so the real parser reads it.
 *
 * Args:
 *     then::string
 *         The `then` value of the one rule (`deny` or `ask`).
 *
 * Returns:
 *     HarnessStack
 *         A one-layer stack with rule `no-rm` that matches a Bash `rm` command.
 */
function stackWithRmRule(then: 'deny' | 'ask'): HarnessStack {
  const text = JSON.stringify({
    harness: 'demo',
    version: 1,
    rules: [{ id: 'no-rm', when: 'before-tool', if: { tool: 'Bash', command: '^rm ' }, then, reason: 'no deleting', strength: 'wall' }],
  });
  return { layers: [{ source: 'session', path: '/w/stack.harness', sha256: createHash('sha256').update(text).digest('hex'), text }] };
}

const EMPTY_STACK: HarnessStack = { layers: [] };
const DENY_STACK = stackWithRmRule('deny');
const ASK_STACK = stackWithRmRule('ask');

/**
 * Builds a gate over fake dependencies that serves one stack.
 *
 * Args:
 *     stack::HarnessStack
 *         The stack every session gets.
 *
 * Returns:
 *     HarnessGate
 *         The gate.
 */
function gateFor(stack: HarnessStack): HarnessGate {
  return new HarnessGate({
    getStack: async () => stack,
    isStopped: () => false,
    onStackBroken: () => undefined,
    getFixedProtectedPaths: () => [],
    getWorkspaceDefaultHarnessPath: async () => null,
    writeRow: async () => undefined,
  });
}

/**
 * Builds the PreToolUse callback of a hooks object for one session.
 *
 * Args:
 *     sessionId::string | null
 *         The session id, or null for a hook with no session.
 *
 * Returns:
 *     (input, toolUseID, options) => Promise<any>
 *         The callback.
 */
function makeHook(sessionId: string | null = SESSION) {
  const hooks = new AgentToolHooks({
    workspacePath: '/w',
    sessionId: sessionId ?? undefined,
    emit: vi.fn(),
    logAgentMessage: vi.fn().mockResolvedValue(undefined),
    logSecurity: vi.fn(),
  });
  return hooks.createPreToolUseHook();
}

/** Ranks hook answers the way the SDK does for parallel hooks: deny, then ask, then allow. */
const RANK: Record<string, number> = { deny: 3, ask: 2, allow: 1 };
function pickByPrecedence(results: any[]): any {
  return [...results].sort(
    (a, b) => (RANK[b.hookSpecificOutput?.permissionDecision] ?? 0) - (RANK[a.hookSpecificOutput?.permissionDecision] ?? 0),
  )[0];
}

const ALLOW_HOOK_RESULT = {
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'user hook' },
};

let started: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  await initShellParserFromPackages();
});

beforeEach(() => {
  vi.mocked(getSessionHarness).mockReset();
  vi.mocked(getSessionHarness).mockResolvedValue(EMPTY_STACK);
  vi.mocked(claudeShellPre).mockClear();
  started = vi.spyOn(agentToolActivity, 'started');
  setHarnessGate(gateFor(DENY_STACK));
});

afterEach(() => {
  setHarnessGate(null);
  vi.restoreAllMocks();
});

describe('AgentToolHooks PreToolUse hook and the harness gate', () => {
  it('rm -rf build under rule no-rm gives deny with no-rm in the reason', async () => {
    const out = await makeHook()(RM, 'tu1', OPTS);
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(out.hookSpecificOutput.permissionDecisionReason).toBe('Harness rule no-rm: no deleting');
  });

  it('harness deny wins over a parallel allow hook', async () => {
    const hook = makeHook();
    const results = await Promise.all([hook(RM, 'tu1', OPTS), Promise.resolve(ALLOW_HOOK_RESULT)]);
    expect(pickByPrecedence(results).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('an ask rule gives permissionDecision ask', async () => {
    setHarnessGate(gateFor(ASK_STACK));
    const out = await makeHook()(RM, 'tu1', OPTS);
    expect(out.hookSpecificOutput).toMatchObject({ permissionDecision: 'ask' });
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('no-rm');
  });

  it('a harness ask still records the tool start and opens the shell window once, after the gate', async () => {
    const gate = gateFor(ASK_STACK);
    const decide = vi.spyOn(gate, 'decide');
    setHarnessGate(gate);
    const out = await makeHook()(RM, 'tu1', OPTS);
    expect(out.hookSpecificOutput).toMatchObject({ permissionDecision: 'ask' });
    expect(started).toHaveBeenCalledTimes(1);
    expect(started).toHaveBeenCalledWith(SESSION, 'tu1', 'Bash', RM.tool_input);
    expect(claudeShellPre).toHaveBeenCalledTimes(1);
    expect(claudeShellPre).toHaveBeenCalledWith(SESSION, 'tu1', RM.tool_input);
    expect(decide.mock.invocationCallOrder[0]).toBeLessThan(started.mock.invocationCallOrder[0]);
  });

  it('a harness deny records no tool start and opens no shell window', async () => {
    await makeHook()(RM, 'tu1', OPTS);
    expect(started).not.toHaveBeenCalled();
    expect(claudeShellPre).not.toHaveBeenCalled();
  });

  it('no-decision reaches the existing logic', async () => {
    setHarnessGate(gateFor(EMPTY_STACK));
    const out = await makeHook()(LS, 'tu1', OPTS);
    expect(started).toHaveBeenCalledTimes(1);
    expect(out).toEqual({});
  });

  it('the gate runs before any other statement of the callback', async () => {
    const gate = gateFor(DENY_STACK);
    const decide = vi.spyOn(gate, 'decide');
    setHarnessGate(gate);
    await makeHook()(RM, 'tu1', OPTS);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0]).toMatchObject<Partial<HarnessInput>>({ sessionId: SESSION, provider: 'claude-code', toolName: 'Bash', cwd: '/w' });
    // A deny returns before agentToolActivity.started, the first old statement.
    expect(started).not.toHaveBeenCalled();
    const later = gateFor(EMPTY_STACK);
    const laterDecide = vi.spyOn(later, 'decide');
    setHarnessGate(later);
    await makeHook()(LS, 'tu2', OPTS);
    expect(laterDecide.mock.invocationCallOrder[0]).toBeLessThan(started.mock.invocationCallOrder[0]);
  });

  it('no gate set and a non-empty stack gives deny with harness:error in the reason', async () => {
    setHarnessGate(null);
    vi.mocked(getSessionHarness).mockResolvedValue(DENY_STACK);
    const out = await makeHook()(LS, 'tu1', OPTS);
    expect(out.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('harness:error');
  });

  it('no gate set and an empty stack reaches the existing logic', async () => {
    setHarnessGate(null);
    vi.mocked(getSessionHarness).mockResolvedValue(EMPTY_STACK);
    await makeHook()(LS, 'tu1', OPTS);
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('a hook with no session id skips the gate and reaches the existing logic', async () => {
    const gate = gateFor(DENY_STACK);
    const decide = vi.spyOn(gate, 'decide');
    setHarnessGate(gate);
    const out = await makeHook(null)(RM, 'tu1', OPTS);
    expect(decide).not.toHaveBeenCalled();
    expect(out).toEqual({});
  });
});
