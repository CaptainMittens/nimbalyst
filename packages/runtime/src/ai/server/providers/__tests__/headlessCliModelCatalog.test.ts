// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const childProcessMocks = vi.hoisted(() => ({
  execFile: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  execFile: childProcessMocks.execFile,
}));

import { CursorAgentProvider } from '../CursorAgentProvider';
import { GrokBuildProvider } from '../GrokBuildProvider';
import { scrubProviderApiKeys } from '../../providerApiKeyScrub';
import {
  configureDetectedModelCatalog,
  getCatalogState,
  requestExplicitCheck,
  resetDetectedModelCatalogForTests,
} from '../../modelCatalog/detectedModelCatalog';
import type { DetectedModelRecord, SavedModelList } from '../../modelCatalog/types';

const credentialNames = [
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CURSOR_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY',
  'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY',
];

// The catalog comes from the host. A test host has none, so this gives it an in-memory store.
const saveList = vi.fn<(record: SavedModelList) => void>();

function configureCatalog(options: { lists?: SavedModelList[]; autoCheck?: boolean } = {}) {
  resetDetectedModelCatalogForTests();
  saveList.mockClear();
  configureDetectedModelCatalog({
    persistence: { loadAll: () => ({ lists: options.lists ?? [], firstSeen: [] }), saveList, saveFirstSeen: vi.fn() },
    getRetainedModelIds: () => [],
    isAutoCheckEnabled: () => options.autoCheck ?? true,
    onNewModels: vi.fn(),
    onListChanged: vi.fn(),
    onStatusChanged: vi.fn(),
  });
}

beforeEach(() => {
  configureCatalog();
});

afterEach(() => {
  childProcessMocks.execFile.mockReset();
  CursorAgentProvider.setCursorPathLoader(null);
  GrokBuildProvider.setGrokPathLoader(null);
  for (const provider of [CursorAgentProvider, GrokBuildProvider]) {
    provider.setShellEnvironmentLoader(null);
    provider.setEnhancedPathLoader(null);
  }
  resetDetectedModelCatalogForTests();
  vi.unstubAllEnvs();
});

describe('headless CLI model catalogs', () => {
  it('scrubs API keys and alternate auth tokens while preserving CLI login configuration', () => {
    const env = { ...Object.fromEntries(credentialNames.map((key) => [key, 'synthetic'])), HOME: '/fixture/home' };
    expect(scrubProviderApiKeys(env)).toEqual({ HOME: '/fixture/home' });
  });

  it.each([false, true])('uses scrubbed environments for both catalogs (shell loaders: %s)', async (withLoaders) => {
    for (const key of credentialNames) vi.stubEnv(key, 'synthetic-parent');
    for (const provider of [CursorAgentProvider, GrokBuildProvider]) {
      if (withLoaders) {
        provider.setShellEnvironmentLoader(() => ({ CURSOR_API_KEY: 'synthetic-shell', SHELL_MARKER: 'present' }));
        provider.setEnhancedPathLoader(() => '/fixture/bin');
      }
      childProcessMocks.execFile.mockImplementation((_command, _args, _options, callback) => callback(null, '', ''));
      await provider.getModels();
      const env = childProcessMocks.execFile.mock.lastCall![2].env;
      for (const key of credentialNames) expect(env[key], key).toBeUndefined();
      expect(env.HOME).toBe(process.env.HOME);
      if (withLoaders) expect(env).toMatchObject({ PATH: '/fixture/bin', SHELL_MARKER: 'present' });
      expect(process.env.CURSOR_API_KEY).toBe('synthetic-parent');
    }
  });

  it('discovers Grok models without synchronously blocking the caller', async () => {
    childProcessMocks.execFile.mockImplementation((_command, _args, _options, callback) => {
      queueMicrotask(() => callback(null, 'Available models:\n  * grok-4.6 (default)\n  - grok-4.5\n', ''));
    });

    // The rows come in a fixed order, whatever order the CLI prints.
    await expect(GrokBuildProvider.getModels()).resolves.toEqual([
      { id: 'grok-build:grok-4.5', name: 'grok-4.5', provider: 'grok-build' },
      { id: 'grok-build:grok-4.6', name: 'grok-4.6', provider: 'grok-build' },
    ]);
    expect(childProcessMocks.execFile).toHaveBeenCalledWith(
      'grok',
      ['models'],
      expect.objectContaining({ encoding: 'utf8', timeout: 10_000 }),
      expect.any(Function),
    );
  });

  it('discovers Cursor models without synchronously blocking the caller', async () => {
    childProcessMocks.execFile.mockImplementation((_command, _args, _options, callback) => {
      queueMicrotask(() => callback(
        null,
        'Available models\n\nauto - Auto (current, default)\ngpt-5.3-codex - Codex 5.3\n',
        '',
      ));
    });

    await expect(CursorAgentProvider.getModels()).resolves.toEqual([
      { id: 'cursor-agent:auto', name: 'Auto', provider: 'cursor-agent' },
      { id: 'cursor-agent:gpt-5.3-codex', name: 'Codex 5.3', provider: 'cursor-agent' },
    ]);
    expect(childProcessMocks.execFile).toHaveBeenCalledWith(
      'cursor-agent',
      ['--list-models'],
      expect.objectContaining({ encoding: 'utf8', timeout: 15_000 }),
      expect.any(Function),
    );
  });
});

// Grok and Cursor keep their lists in the shared catalog. A failed check serves the
// saved list, then the rows that each provider showed before the catalog existed.
const sources = [
  {
    label: 'Grok',
    id: 'grok-build',
    provider: GrokBuildProvider,
    command: 'grok',
    limitSeconds: 10,
    product: 'Grok Build',
    setPathLoader: (path: string) => GrokBuildProvider.setGrokPathLoader(() => path),
    listing: (ids: string[]) =>
      `Default model: ${ids[0]}\n\nAvailable models:\n${ids.map((id, index) => `  ${index === 0 ? '*' : '-'} ${id}`).join('\n')}\n`,
    row: (id: string) => ({ id: `grok-build:${id}`, name: id, provider: 'grok-build' }),
    record: (id: string): DetectedModelRecord => ({ rowId: `grok-build:${id}`, model: id, displayName: id }),
    fallbackRows: [{ id: 'grok-build:grok-4.6', name: 'grok-4.6', provider: 'grok-build' }],
  },
  {
    label: 'Cursor',
    id: 'cursor-agent',
    provider: CursorAgentProvider,
    command: 'cursor-agent',
    limitSeconds: 15,
    product: 'Cursor Agent',
    setPathLoader: (path: string) => CursorAgentProvider.setCursorPathLoader(() => path),
    listing: (ids: string[]) => `Available models\n\n${ids.map((id) => `${id} - Name of ${id}`).join('\n')}\n`,
    row: (id: string) => ({ id: `cursor-agent:${id}`, name: `Name of ${id}`, provider: 'cursor-agent' }),
    record: (id: string): DetectedModelRecord => ({ rowId: `cursor-agent:${id}`, model: id, displayName: `Name of ${id}` }),
    fallbackRows: [{ id: 'cursor-agent:auto', name: 'Auto', provider: 'cursor-agent' }],
  },
];

/**
 * What the CLI prints when it exits 0 (to stdout, and to stderr when `printedToStderr` is given),
 * or the error that `execFile` reports together with what the CLI printed to stderr.
 */
function cliAnswers(
  answer: string | { error: Error & { code?: unknown; killed?: boolean }; stderr?: string },
  printedToStderr = ''
) {
  childProcessMocks.execFile.mockImplementation((_command, _args, _options, callback) => {
    queueMicrotask(() => (typeof answer === 'string'
      ? callback(null, answer, printedToStderr)
      : callback(answer.error, '', answer.stderr ?? '')));
  });
}

const cliFailure = (stderr: string, extra: { code?: unknown; killed?: boolean } = {}) => ({
  error: Object.assign(new Error(`Command failed: cli\n${stderr}`), { code: 1, ...extra }),
  stderr,
});

describe.each(sources)('$label model list through the catalog', (source) => {
  const savedList = (ids: string[], cacheKey = source.command): SavedModelList => ({
    version: 1,
    provider: source.id,
    cacheKey,
    refreshedAt: Date.now() - 1000,
    models: ids.map(source.record),
  });

  it('lists the models in a fixed order and saves them under the CLI path', async () => {
    cliAnswers(source.listing(['model-b', 'model-a']));

    expect(await source.provider.getModels()).toEqual([source.row('model-a'), source.row('model-b')]);

    expect(saveList).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: source.id,
      cacheKey: source.command,
      models: [source.record('model-a'), source.record('model-b')],
    }));
    expect(getCatalogState(source.id).status).toMatchObject({ state: 'up-to-date', origin: 'fresh', modelCount: 2 });
  });

  it('saves the list under the path that the CLI is started from', async () => {
    source.setPathLoader('/fixture/bin/cli');
    cliAnswers(source.listing(['model-a']));

    await source.provider.getModels();

    expect(childProcessMocks.execFile.mock.lastCall![0]).toBe('/fixture/bin/cli');
    expect(saveList).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cacheKey: '/fixture/bin/cli' }));
  });

  it('keeps the saved list and sets the status when the CLI fails', async () => {
    configureCatalog({ lists: [savedList(['model-saved'])] });
    cliAnswers(cliFailure('boom\nmore'));

    expect(await source.provider.getModels()).toEqual([source.row('model-saved')]);

    expect(getCatalogState(source.id).status).toMatchObject({ state: 'check-failed', origin: 'saved', message: 'boom' });
    expect(saveList).not.toHaveBeenCalled();
  });

  it('shows the rows from before the catalog when the CLI fails and nothing is saved', async () => {
    cliAnswers(cliFailure('boom'));

    expect(await source.provider.getModels()).toEqual(source.fallbackRows);

    expect(getCatalogState(source.id).status).toMatchObject({ state: 'check-failed', origin: 'built-in', message: 'boom' });
  });

  it.each([
    ['the CLI is not installed', cliFailure('', { code: 'ENOENT' }), 'check-failed', `The ${source.command} command was not found`],
    ['the CLI does not answer in time', cliFailure('', { killed: true }), 'check-failed', `${source.command} did not answer within ${source.limitSeconds} seconds`],
    ['the CLI is signed out', cliFailure('Error: Not logged in. Run login first.'), 'needs-sign-in', `Sign in to ${source.product} to see its models`],
  ])('names the cause when %s', async (_label, failure, state, message) => {
    configureCatalog({ lists: [savedList(['model-saved'])] });
    cliAnswers(failure);

    expect(await source.provider.getModels()).toEqual([source.row('model-saved')]);

    expect(getCatalogState(source.id).status).toMatchObject({ state, message });
  });

  it('keeps the saved list when the CLI lists no models', async () => {
    configureCatalog({ lists: [savedList(['model-saved'])] });
    cliAnswers('');

    expect(await source.provider.getModels()).toEqual([source.row('model-saved')]);

    expect(getCatalogState(source.id).status).toMatchObject({ state: 'check-failed', message: 'The tool listed no models' });
    expect(saveList).not.toHaveBeenCalled();
  });

  // A CLI that is signed out can exit 0 and print its complaint where the list should be.
  it.each([
    ['stdout', 'You are not authenticated.\n\nDefault model: grok-4.6', ''],
    ['stderr', '', ' Not logged in'],
  ])('names a signed-out CLI that exits 0 and prints its complaint to %s', async (_label, stdout, stderr) => {
    configureCatalog({ lists: [savedList(['model-saved'])] });
    cliAnswers(stdout, stderr);

    expect(await source.provider.getModels()).toEqual([source.row('model-saved')]);

    expect(getCatalogState(source.id).status).toMatchObject({
      state: 'needs-sign-in',
      message: `Sign in to ${source.product} to see its models`,
    });
    expect(saveList).not.toHaveBeenCalled();
  });

  it('still says the tool listed no models when the CLI exits 0 with no list and no sign-in text', async () => {
    configureCatalog({ lists: [savedList(['model-saved'])] });
    cliAnswers('Available models:\n', 'A new version is available');

    expect(await source.provider.getModels()).toEqual([source.row('model-saved')]);

    expect(getCatalogState(source.id).status).toMatchObject({ state: 'check-failed', message: 'The tool listed no models' });
  });

  it('lists the models of a CLI that prints a sign-in word to stderr and also lists models', async () => {
    cliAnswers(source.listing(['model-a']), 'warning: the proxy answered unauthorized, so the direct route was used');

    expect(await source.provider.getModels()).toEqual([source.row('model-a')]);

    expect(getCatalogState(source.id).status).toMatchObject({ state: 'up-to-date', modelCount: 1 });
  });

  it('does not serve a list that another CLI path saved after a failed check', async () => {
    configureCatalog({ lists: [savedList(['model-old'], '/old/bin/cli')] });
    source.setPathLoader('/new/bin/cli');
    cliAnswers(cliFailure('boom'));

    expect(await source.provider.getModels()).toEqual(source.fallbackRows);
  });

  it('counts the same models in another order as no change', async () => {
    cliAnswers(source.listing(['model-b', 'model-a']));
    await source.provider.getModels();
    cliAnswers(source.listing(['model-a', 'model-b']));

    expect(await source.provider.getModels()).toEqual([source.row('model-a'), source.row('model-b')]);

    expect(saveList).toHaveBeenCalledOnce();
  });

  it('runs the CLI with auto-check off only after a click', async () => {
    configureCatalog({ autoCheck: false });
    cliAnswers(source.listing(['model-a']));

    expect(await source.provider.getModels()).toEqual(source.fallbackRows);
    expect(childProcessMocks.execFile).not.toHaveBeenCalled();

    requestExplicitCheck(source.id);

    expect(await source.provider.getModels()).toEqual([source.row('model-a')]);
    expect(childProcessMocks.execFile).toHaveBeenCalledOnce();
  });
});
