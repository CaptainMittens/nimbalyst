// @vitest-environment node
/**
 * The main PreToolUse hook entry blocks the call when the hook fails, but only for a
 * harnessed session. A session with no harness layer keeps the old behaviour, so an old CLI
 * that does not know `onFailure` still runs it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('../cliPathResolver', () => ({ resolveClaudeAgentCliPath: async () => '/fake/claude' }));
vi.mock('../../../../../electron/claudeCodeEnvironment', () => ({
  setupClaudeCodeEnvironment: () => ({}),
  resolveNativeBinaryPath: () => undefined,
}));
vi.mock('../../../harness/getSessionHarness', () => ({ getSessionHarness: vi.fn() }));

import { getSessionHarness } from '../../../harness/getSessionHarness';
import type { HarnessStack } from '../../../harness/harnessStack';
import { buildSdkOptions } from '../sdkOptionsBuilder';

const ONE_LAYER: HarnessStack = {
  layers: [{ source: 'session', path: '/proj/a.harness', sha256: 'x', text: 'harness: demo\nversion: 1\n' }],
};
const EMPTY_STACK: HarnessStack = { layers: [] };

/**
 * Builds the options of a turn and gives the first PreToolUse entry.
 *
 * Args:
 *     stack::HarnessStack | Error
 *         What the session store gives back for the session (an Error makes it throw).
 *     sessionId::string | null
 *         The session of the turn (null means the turn has none).
 *
 * Returns:
 *     Promise<object>
 *         The first `PreToolUse` hook entry.
 */
async function preToolUseEntry(stack: HarnessStack | Error, sessionId: string | null = 'session-1') {
  if (stack instanceof Error) vi.mocked(getSessionHarness).mockRejectedValue(stack);
  else vi.mocked(getSessionHarness).mockResolvedValue(stack);
  const { options } = await buildSdkOptions(
    {
      resolveModelVariant: () => 'opus',
      getMcpServersSnapshot: async () => ({}),
      createCanUseToolHandler: () => () => true,
      toolHooksService: {
        createPreToolUseHook: () => () => ({}),
        createPostToolUseHook: () => () => ({}),
        createPermissionDeniedHook: () => () => ({}),
      },
      teammateManager: { resolveTeamContext: async () => undefined, packagedBuildOptions: undefined },
      sessions: { getSessionId: () => null },
      config: {},
      abortController: new AbortController(),
    } as unknown as Parameters<typeof buildSdkOptions>[0],
    {
      message: 'hello',
      workspacePath: '/tmp/workspace',
      sessionId: sessionId ?? undefined,
      settingsEnv: {},
      shellEnv: {},
      systemPrompt: '',
      currentMode: undefined,
      imageContentBlocks: [],
      documentContentBlocks: [],
    } as Parameters<typeof buildSdkOptions>[1],
  );
  return options.hooks!.PreToolUse![0];
}

afterEach(() => {
  vi.mocked(getSessionHarness).mockReset();
});

describe('buildSdkOptions PreToolUse onFailure', () => {
  it('has onFailure block with one harness layer', async () => {
    expect((await preToolUseEntry(ONE_LAYER)).onFailure).toBe('block');
  });

  it('has no onFailure with an empty stack', async () => {
    expect((await preToolUseEntry(EMPTY_STACK)).onFailure).toBeUndefined();
  });

  it('has no onFailure with no sessionId, and never reads the stack', async () => {
    expect((await preToolUseEntry(ONE_LAYER, null)).onFailure).toBeUndefined();
    expect(getSessionHarness).not.toHaveBeenCalled();
  });

  it('has onFailure block when the stack cannot be read (fail closed)', async () => {
    expect((await preToolUseEntry(new Error('store is down'))).onFailure).toBe('block');
  });
});
