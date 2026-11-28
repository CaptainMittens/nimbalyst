// @vitest-environment node
/**
 * The teammate PreToolUse hook entry blocks the call when the hook fails, but only when the
 * lead session runs a harness. The teammate uses the id of its lead session.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const sdkQuery = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: sdkQuery }));
vi.mock('../../harness/getSessionHarness', () => ({ getSessionHarness: vi.fn() }));

import { getSessionHarness } from '../../harness/getSessionHarness';
import type { HarnessStack } from '../../harness/harnessStack';
import { TeammateManager, type TeammateManagerDeps } from '../TeammateManager';

const ONE_LAYER: HarnessStack = {
  layers: [{ source: 'session', path: '/proj/a.harness', sha256: 'x', text: 'harness: demo\nversion: 1\n' }],
};
const EMPTY_STACK: HarnessStack = { layers: [] };

/**
 * Starts one teammate stream with a fake SDK query and gives the first PreToolUse entry.
 *
 * Args:
 *     stack::HarnessStack
 *         What the session store gives back for the lead session.
 *     sessionId::string | null
 *         The lead session id (null means the lead has none).
 *
 * Returns:
 *     Promise<object>
 *         The first `PreToolUse` hook entry that the teammate query got.
 */
async function teammateEntry(stack: HarnessStack, sessionId: string | null = 'lead-session') {
  vi.mocked(getSessionHarness).mockResolvedValue(stack);
  sdkQuery.mockReturnValue({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) });
  const manager = new TeammateManager({
    logNonBlocking: vi.fn(),
    emit: vi.fn(),
    createPreToolUseHook: () => () => ({}),
    createPostToolUseHook: () => () => ({}),
    createCanUseToolHandler: () => () => ({ behavior: 'allow' }),
    getAbortSignal: () => undefined,
    interruptWithMessage: vi.fn(),
  } as unknown as TeammateManagerDeps);
  await (manager as any).streamTeammateOutput(
    sessionId ?? undefined, 'agent-1', 'team', 'alice', 'prompt', 'general-purpose', 'haiku', 'blue', new AbortController(),
  );
  return sdkQuery.mock.calls[0][0].options.hooks.PreToolUse[0];
}

afterEach(() => {
  vi.mocked(getSessionHarness).mockReset();
  sdkQuery.mockReset();
});

describe('TeammateManager PreToolUse onFailure', () => {
  it('has onFailure block with one harness layer, read from the lead session', async () => {
    expect((await teammateEntry(ONE_LAYER)).onFailure).toBe('block');
    expect(getSessionHarness).toHaveBeenCalledWith('lead-session');
  });

  it('has no onFailure with an empty stack', async () => {
    expect((await teammateEntry(EMPTY_STACK)).onFailure).toBeUndefined();
  });

  it('has no onFailure with no sessionId, and never reads the stack', async () => {
    expect((await teammateEntry(ONE_LAYER, null)).onFailure).toBeUndefined();
    expect(getSessionHarness).not.toHaveBeenCalled();
  });
});
