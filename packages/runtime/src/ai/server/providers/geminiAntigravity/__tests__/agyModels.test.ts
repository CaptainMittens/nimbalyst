// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureDetectedModelCatalog,
  getCatalogState,
  requestExplicitCheck,
  resetDetectedModelCatalogForTests,
} from '../../../modelCatalog/detectedModelCatalog';
import type { FirstSeenRecord, SavedModelList } from '../../../modelCatalog/types';
import { GeminiCodingAgentProvider } from '../../GeminiCodingAgentProvider';
import { listAgyModels, type AgyExecFile } from '../agyModels';

describe('listAgyModels', () => {
  it('coalesces concurrent calls for the same command into a single subprocess', async () => {
    let resolveExec!: (value: { stdout: string }) => void;
    const exec = vi.fn<AgyExecFile>(() => new Promise((resolve) => {
      resolveExec = resolve;
    }));

    const first = listAgyModels('/usr/local/bin/agy', {}, exec);
    const second = listAgyModels('/usr/local/bin/agy', {}, exec);
    const third = listAgyModels('/usr/local/bin/agy', {}, exec);

    expect(exec).toHaveBeenCalledTimes(1);

    resolveExec({
      stdout: [
        'gemini-4-neon-low\tGemini 4 Neon (Low)',
        'gemini-4-neon-high\tGemini 4 Neon (High)',
      ].join('\n'),
    });

    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1).toEqual(r2);
    expect(r2).toEqual(r3);
    expect(r1.map(m => m.id)).toEqual(['antigravity-gemini-agent:agy/gemini-4-neon']);
  });

  it('does not reuse an in-flight catalog from another CLI profile', async () => {
    const exec = vi.fn<AgyExecFile>(async (_command, _args, { env }) => ({
      stdout: `gemini-${env.USERPROFILE}\tFixture\n`,
    }));
    const [a, b] = await Promise.all([
      listAgyModels('agy', { USERPROFILE: 'first' }, exec),
      listAgyModels('agy', { USERPROFILE: 'second' }, exec),
    ]);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(a[0].id).toBe('antigravity-gemini-agent:agy/gemini-first');
    expect(b[0].id).toBe('antigravity-gemini-agent:agy/gemini-second');
  });

  // A failed call no longer comes back as a list with only the default row. The
  // caller gets the error as it was, with `killed` and `code` that tell a timeout
  // from an exit with an error.
  it('rejects with the original error, then starts a fresh subprocess after the failed call settles', async () => {
    const notSignedIn = Object.assign(new Error('not signed in'), { killed: false, code: 1 });
    const exec = vi.fn<AgyExecFile>()
      .mockRejectedValueOnce(notSignedIn)
      .mockResolvedValueOnce({ stdout: 'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)\n' });

    await expect(listAgyModels('/opt/bin/agy', {}, exec)).rejects.toBe(notSignedIn);

    const recovered = await listAgyModels('/opt/bin/agy', {}, exec);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(recovered.map(m => m.id)).toEqual(['antigravity-gemini-agent:agy/gemini-4-carbon-medium']);
  });

  it('lists only what agy reports, so an answer with no models stays empty', async () => {
    const exec = vi.fn<AgyExecFile>().mockResolvedValue({ stdout: 'Fetching available models...\n' });
    expect(await listAgyModels('/opt/bin/agy', {}, exec)).toEqual([]);
  });
});

const AGY = '/nonexistent/agy';
const AGY_PROVIDER = 'antigravity-gemini-agent';
const AGY_OUTPUT = [
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-pro-orchestrator-argon\tOrchestrator (Argon)',
].join('\n');
const DEFAULT_ROW = {
  id: 'antigravity-gemini-agent:agy/default',
  name: 'Antigravity CLI (default model)',
  provider: AGY_PROVIDER,
};
const NEON_ROW = {
  id: 'antigravity-gemini-agent:agy/gemini-4-neon',
  name: 'Gemini 4 Neon (Antigravity CLI)',
  provider: AGY_PROVIDER,
  effortLevels: ['low', 'high'],
};
const ARGON_ROW = {
  id: 'antigravity-gemini-agent:agy/gemini-pro-orchestrator-argon',
  name: 'Orchestrator (Argon) (Antigravity CLI)',
  provider: AGY_PROVIDER,
};
const SAVED_BY_AN_EARLIER_RUN: SavedModelList = {
  version: 1,
  provider: AGY_PROVIDER,
  cacheKey: AGY,
  refreshedAt: Date.now() - 1000,
  models: [
    { rowId: NEON_ROW.id, model: 'gemini-4-neon', displayName: NEON_ROW.name, effortLevels: ['low', 'high'] },
    { rowId: ARGON_ROW.id, model: 'gemini-pro-orchestrator-argon', displayName: ARGON_ROW.name },
  ],
};

/** What `execFile` rejects with when agy exits with an error. */
const exitFailure = (message: string) => Object.assign(new Error(message), { killed: false, code: 1 });
/** What `execFile` rejects with when its 10 s limit kills the process. */
const timeoutFailure = () =>
  Object.assign(new Error('Command failed: agy models\n'), { killed: true, code: null, signal: 'SIGTERM' });

describe('Gemini models through the catalog', () => {
  // The catalog comes from the host. A test host has none, so this gives it an
  // in-memory store, with auto-check on unless a test turns that off.
  function useCatalog({ autoCheck = true, saved = [] }: { autoCheck?: boolean; saved?: SavedModelList[] } = {}) {
    const persistence = {
      loadAll: vi.fn(() => ({ lists: saved, firstSeen: [] as FirstSeenRecord[] })),
      saveList: vi.fn<(record: SavedModelList) => void>(),
      saveFirstSeen: vi.fn<(record: FirstSeenRecord) => void>(),
    };
    resetDetectedModelCatalogForTests();
    configureDetectedModelCatalog({
      persistence,
      getRetainedModelIds: () => [],
      isAutoCheckEnabled: () => autoCheck,
      onNewModels: () => undefined,
      onListChanged: () => undefined,
      onStatusChanged: () => undefined,
    });
    return persistence;
  }
  const status = () => getCatalogState(AGY_PROVIDER).status;

  beforeEach(() => {
    vi.spyOn(GeminiCodingAgentProvider, 'cliPath').mockReturnValue(AGY);
    vi.spyOn(GeminiCodingAgentProvider, 'readLoginStatus').mockResolvedValue({ signedIn: true });
    useCatalog();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDetectedModelCatalogForTests();
  });

  it('lists the default row first, then the rows after the family collapse', async () => {
    const persistence = useCatalog();
    const exec = vi.fn<AgyExecFile>().mockResolvedValue({ stdout: AGY_OUTPUT });

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW, NEON_ROW, ARGON_ROW]);
    expect(status()).toMatchObject({ state: 'up-to-date', origin: 'fresh', modelCount: 2 });
    // The saved list holds what agy reports and is keyed by the agy path.
    expect(persistence.saveList).toHaveBeenCalledWith(expect.objectContaining({ provider: AGY_PROVIDER, cacheKey: AGY }));
    expect(persistence.saveList.mock.calls[0][0].models.map((record) => record.rowId)).toEqual([NEON_ROW.id, ARGON_ROW.id]);
  });

  it('a signed-out agy gives needs-sign-in and keeps the default row', async () => {
    const readLoginStatus = vi.spyOn(GeminiCodingAgentProvider, 'readLoginStatus').mockResolvedValue({ signedIn: false });
    const exec = vi.fn<AgyExecFile>().mockRejectedValue(exitFailure('Command failed: agy models\nnot signed in'));

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW]);
    expect(readLoginStatus).toHaveBeenCalledTimes(1);
    expect(status()).toMatchObject({
      state: 'needs-sign-in',
      origin: 'built-in',
      message: 'Sign in to Antigravity to see its models',
    });
  });

  it('a timeout gives check-failed, and no login probe runs', async () => {
    const readLoginStatus = vi.spyOn(GeminiCodingAgentProvider, 'readLoginStatus').mockResolvedValue({ signedIn: false });
    const exec = vi.fn<AgyExecFile>().mockRejectedValue(timeoutFailure());

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW]);
    expect(readLoginStatus).not.toHaveBeenCalled();
    expect(status()).toMatchObject({ state: 'check-failed', message: 'agy did not answer within 10 seconds' });
  });

  it('gives check-failed with the first line of the message when agy is signed in and the error has no stderr', async () => {
    const exec = vi.fn<AgyExecFile>().mockRejectedValue(exitFailure('agy could not reach the server\nsecond line of detail'));

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW]);
    expect(status()).toMatchObject({ state: 'check-failed', message: 'agy could not reach the server' });
  });

  // `execFile` writes "Command failed: <command>" as the first line of the message
  // and puts what the process printed in `stderr`. The status needs the stderr line.
  it.each([
    ['a plain stderr', 'boom\nmore'],
    ['a stderr that starts with blank lines and spaces', '\n  boom  \nmore'],
  ])('gives check-failed with the first line of stderr when the error has it: %s', async (_name, stderr) => {
    const failure = Object.assign(exitFailure(`Command failed: ${AGY} models\n${stderr}`), { stderr });
    const exec = vi.fn<AgyExecFile>().mockRejectedValue(failure);

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW]);
    expect(status()).toMatchObject({ state: 'check-failed', message: 'boom' });
  });

  it('gives check-failed with the first line of the message when stderr is blank', async () => {
    const failure = Object.assign(exitFailure('agy could not reach the server\nsecond line of detail'), { stderr: ' \n' });
    const exec = vi.fn<AgyExecFile>().mockRejectedValue(failure);

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW]);
    expect(status()).toMatchObject({ state: 'check-failed', message: 'agy could not reach the server' });
  });

  it('gives check-failed with the original error when the login probe fails too', async () => {
    vi.spyOn(GeminiCodingAgentProvider, 'readLoginStatus').mockRejectedValue(new Error('probe crashed'));
    const exec = vi.fn<AgyExecFile>().mockRejectedValue(exitFailure('agy could not reach the server'));

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW]);
    expect(status()).toMatchObject({ state: 'check-failed', message: 'agy could not reach the server' });
  });

  it('a failure keeps the saved list', async () => {
    const exec = vi.fn<AgyExecFile>()
      .mockResolvedValueOnce({ stdout: AGY_OUTPUT })
      .mockRejectedValueOnce(exitFailure('agy could not reach the server'));

    await GeminiCodingAgentProvider.getModels({ exec });
    const afterFailure = await GeminiCodingAgentProvider.getModels({ exec });

    expect(afterFailure).toEqual([DEFAULT_ROW, NEON_ROW, ARGON_ROW]);
    expect(status()).toMatchObject({ state: 'check-failed', origin: 'saved', modelCount: 2 });
  });

  it('serves the list that an earlier run saved when the first check fails', async () => {
    useCatalog({ saved: [SAVED_BY_AN_EARLIER_RUN] });
    const exec = vi.fn<AgyExecFile>().mockRejectedValue(timeoutFailure());

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW, NEON_ROW, ARGON_ROW]);
  });

  it('does not serve a list that another agy path saved once a check has failed', async () => {
    // A check with the old agy saves a list. The next check uses another agy and fails.
    const cliPath = vi.spyOn(GeminiCodingAgentProvider, 'cliPath').mockReturnValue('/old/path/agy');
    const oldExec = vi.fn<AgyExecFile>().mockResolvedValue({ stdout: AGY_OUTPUT });
    expect(await GeminiCodingAgentProvider.getModels({ exec: oldExec })).toEqual([DEFAULT_ROW, NEON_ROW, ARGON_ROW]);

    cliPath.mockReturnValue(AGY);
    const exec = vi.fn<AgyExecFile>().mockRejectedValue(timeoutFailure());

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW]);
    expect(getCatalogState(AGY_PROVIDER)).toMatchObject({
      models: null,
      status: { state: 'check-failed', origin: 'built-in' },
    });
  });

  it('keeps the saved list when agy answers with no models', async () => {
    const exec = vi.fn<AgyExecFile>()
      .mockResolvedValueOnce({ stdout: AGY_OUTPUT })
      .mockResolvedValueOnce({ stdout: 'Fetching available models...\n' });

    await GeminiCodingAgentProvider.getModels({ exec });
    const afterEmptyAnswer = await GeminiCodingAgentProvider.getModels({ exec });

    expect(afterEmptyAnswer).toEqual([DEFAULT_ROW, NEON_ROW, ARGON_ROW]);
    expect(status()).toMatchObject({ state: 'check-failed', message: 'The tool listed no models' });
  });

  it('lists no models and says why when agy is not installed', async () => {
    vi.spyOn(GeminiCodingAgentProvider, 'cliPath').mockReturnValue(null);
    const exec = vi.fn<AgyExecFile>();

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([]);
    expect(exec).not.toHaveBeenCalled();
    expect(status()).toMatchObject({ state: 'check-failed', message: 'The agy command was not found' });
  });

  it('asks agy only on a marked read when auto-check is off', async () => {
    useCatalog({ autoCheck: false });
    const exec = vi.fn<AgyExecFile>().mockResolvedValue({ stdout: AGY_OUTPUT });

    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW]);
    expect(exec).not.toHaveBeenCalled();

    // "Check now" marks the provider, then the registry reads its models again.
    requestExplicitCheck(AGY_PROVIDER);
    expect(await GeminiCodingAgentProvider.getModels({ exec })).toEqual([DEFAULT_ROW, NEON_ROW, ARGON_ROW]);
    expect(exec).toHaveBeenCalledTimes(1);

    await GeminiCodingAgentProvider.getModels({ exec });
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
