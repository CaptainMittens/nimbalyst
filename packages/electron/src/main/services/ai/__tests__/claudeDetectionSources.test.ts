// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkProvider,
  configureDetectedModelCatalog,
  getCatalogState,
  hasDetectionSource,
  resetDetectedModelCatalogForTests,
} from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';

const h = vi.hoisted(() => ({
  buildLayeredEnv: vi.fn(),
  resolveBundledClaude: vi.fn(),
  resolveUserClaude: vi.fn(),
  createClaudeSource: vi.fn(),
}));
vi.mock('../claudeCliEnvironment', () => ({ buildLayeredClaudeCliEnvironment: h.buildLayeredEnv }));
vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/cliPathResolver', () => ({
  resolveClaudeAgentCliPath: h.resolveBundledClaude,
}));
vi.mock('../claudeExecutableResolver', () => ({ resolveClaudeExecutablePath: h.resolveUserClaude }));
vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/claudeModelDetector', () => ({
  createClaudeDetectionSource: h.createClaudeSource,
}));

import { registerClaudeDetectionSources } from '../claudeDetectionSources';

/**
 * The detector must run what a session runs: the same binary, the same login
 * or key, the same environment. These tests read what the factory hands to the
 * detector, and what the catalog records when the factory fails.
 */

let cliPathSetting: string | undefined;
let authMethod: 'login' | 'api-key';
let apiKey: string | undefined;

function register(): void {
  registerClaudeDetectionSources({
    getApiKey: () => apiKey,
    getAuthMethod: () => authMethod,
    getCliPathSetting: () => cliPathSetting,
  });
}

/** What the factory gave to `createClaudeDetectionSource` at the last check. */
const lastOptions = () => h.createClaudeSource.mock.calls.at(-1)![0];

beforeEach(() => {
  cliPathSetting = undefined;
  authMethod = 'login';
  apiKey = undefined;
  h.buildLayeredEnv.mockReset().mockResolvedValue({ PATH: '/enhanced/bin', HOME: '/home/u' });
  h.resolveBundledClaude.mockReset().mockResolvedValue('/app/bundled/claude');
  h.resolveUserClaude.mockReset().mockReturnValue('/home/u/.claude/local/claude');
  h.createClaudeSource.mockReset().mockImplementation(({ provider }: { provider: string }) => ({
    provider,
    getCacheKey: () => 'key',
    detect: async () => [{ rowId: `${provider}:opus`, model: 'opus', displayName: 'Opus' }],
  }));
  resetDetectedModelCatalogForTests();
  configureDetectedModelCatalog({
    persistence: { loadAll: () => ({ lists: [], firstSeen: [] }), saveList: vi.fn(), saveFirstSeen: vi.fn() },
    getRetainedModelIds: () => [],
    isAutoCheckEnabled: () => true,
    onNewModels: vi.fn(),
    onListChanged: vi.fn(),
    onStatusChanged: vi.fn(),
  });
  register();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetDetectedModelCatalogForTests();
});

describe('registerClaudeDetectionSources', () => {
  it('registers a source for each Claude provider', () => {
    expect(hasDetectionSource('claude-code')).toBe(true);
    expect(hasDetectionSource('claude-code-cli')).toBe(true);
  });

  it('runs the bundled runtime that sessions use, with the layers of a session and no key for a login', async () => {
    apiKey = 'key-from-settings';

    await checkProvider('claude-code');

    expect(lastOptions()).toEqual({
      provider: 'claude-code',
      cliPath: '/app/bundled/claude',
      authMethod: 'login',
      env: { PATH: '/enhanced/bin', HOME: '/home/u' },
    });
    expect(h.resolveBundledClaude).toHaveBeenCalledWith('/enhanced/bin');
    // The check adds no base URL of its own, so the saved list keeps one key from start to start.
    expect(lastOptions().env).not.toHaveProperty('ANTHROPIC_BASE_URL');
  });

  it('keeps the gateway and cloud settings that the layers carry', async () => {
    h.buildLayeredEnv.mockResolvedValue({ PATH: '/p', ANTHROPIC_BASE_URL: 'https://gateway.test/v1', CLAUDE_CODE_USE_BEDROCK: '1' });

    await checkProvider('claude-code');

    expect(lastOptions().env).toEqual({
      PATH: '/p',
      ANTHROPIC_BASE_URL: 'https://gateway.test/v1',
      CLAUDE_CODE_USE_BEDROCK: '1',
    });
  });

  it('takes the key from settings for an API key, and never from the process environment', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'key-from-process-env');
    authMethod = 'api-key';
    apiKey = 'key-from-settings';

    await checkProvider('claude-code');

    expect(lastOptions().authMethod).toBe('api-key');
    expect(lastOptions().env.ANTHROPIC_API_KEY).toBe('key-from-settings');
  });

  it('adds no key for an API key method when settings hold none', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'key-from-process-env');
    authMethod = 'api-key';

    await checkProvider('claude-code');

    expect(lastOptions().env).not.toHaveProperty('ANTHROPIC_API_KEY');
  });

  it('runs the path that the user set before the bundled runtime, as sessions do', async () => {
    cliPathSetting = '/opt/my/claude';

    await checkProvider('claude-code');

    expect(lastOptions().cliPath).toBe('/opt/my/claude');
    expect(h.resolveBundledClaude).not.toHaveBeenCalled();
  });

  it('runs the claude that the user runs in a terminal for the CLI provider', async () => {
    cliPathSetting = '/opt/my/claude';

    await checkProvider('claude-code-cli');

    expect(h.resolveUserClaude).toHaveBeenCalledWith(
      expect.objectContaining({ customPath: '/opt/my/claude', enhancedPath: '/enhanced/bin' })
    );
    expect(lastOptions()).toMatchObject({ provider: 'claude-code-cli', cliPath: '/home/u/.claude/local/claude' });
    expect(h.resolveBundledClaude).not.toHaveBeenCalled();
  });

  it('reads the settings again at every check', async () => {
    await checkProvider('claude-code');
    cliPathSetting = '/opt/other/claude';
    await checkProvider('claude-code');

    expect(h.createClaudeSource.mock.calls.map(([options]) => options.cliPath)).toEqual([
      '/app/bundled/claude',
      '/opt/other/claude',
    ]);
  });

  it('records a failed check with a plain message when the bundled runtime is missing', async () => {
    h.resolveBundledClaude.mockRejectedValue(new Error('The Claude runtime is missing. Reinstall Nimbalyst.'));

    await expect(checkProvider('claude-code')).resolves.toBeDefined();

    expect(getCatalogState('claude-code').status).toMatchObject({
      state: 'check-failed',
      message: 'The Claude runtime is missing. Reinstall Nimbalyst.',
    });
    expect(h.createClaudeSource).not.toHaveBeenCalled();
  });

  it('records a failed check when the CLI provider finds no claude command', async () => {
    h.resolveUserClaude.mockReturnValue('claude');

    await checkProvider('claude-code-cli');

    expect(getCatalogState('claude-code-cli').status).toMatchObject({
      state: 'check-failed',
      message: expect.stringContaining('was not found'),
    });
    expect(h.createClaudeSource).not.toHaveBeenCalled();
  });
});
