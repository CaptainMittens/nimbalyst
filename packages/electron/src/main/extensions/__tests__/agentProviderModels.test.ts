// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAgentProviderContribution, ExtensionManifest } from '@nimbalyst/extension-sdk';
import {
  checkProvider,
  configureDetectedModelCatalog,
  getCatalogState,
  hasDetectionSource,
  recordReportedList,
  resetDetectedModelCatalogForTests,
} from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import {
  getAgentProviderRegistry,
  type AgentProviderEntry,
  type AgentProviderStatus,
} from '../AgentProviderRegistry';
import { getAgentProviderModels, registerAgentProviderModelSource } from '../agentProviderModels';
import {
  __getBridgeForTests,
  installExtensionAgentBridge,
  uninstallExtensionAgentBridge,
} from '../extensionAgentBridge';

/**
 * The host (the process that runs the extension) is the one fake here. The
 * registry, the catalog, the model source and the bridge are the real code, so a
 * test sees what reaches the extension and what the picker gets back.
 */
const host = vi.hoisted(() => ({
  request: vi.fn(),
  startModule: vi.fn(),
  getState: vi.fn(),
  list: vi.fn(),
}));
vi.mock('../PrivilegedExtensionHost', () => ({ getPrivilegedExtensionHost: () => host }));
vi.mock('../../utils/logger', () => ({
  logger: { main: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));

const EXTENSION = 'com.acme.agents';
const PROVIDER = 'acme-agent';

let autoCheck = true;
const saveList = vi.fn();
const onListChanged = vi.fn();
const onStatusChanged = vi.fn();

/**
 * The copies of the module that the fake host holds, one for each workspace, in the order of its
 * list. The real host keeps a copy that it stopped, with the state `stopped`, and refuses a call for
 * a copy that does not run. A test that puts an agent in the registry without a start gets one
 * running copy, in the workspace of the focused window.
 */
let copies: { workspacePath: string; status: 'running' | 'stopped' }[] = [];

const runs = (workspacePath: string) =>
  copies.some((copy) => copy.workspacePath === workspacePath && copy.status === 'running');

function moduleHandle({ workspacePath, status }: (typeof copies)[number]) {
  return {
    extensionId: EXTENSION,
    moduleId: 'acme-server',
    workspacePath,
    state: status === 'running' ? { status, startedAt: 0, methods: [] as string[] } : { status, stoppedAt: 0 },
  };
}

/** The host starts the module in a workspace, or starts again the copy that it stopped there. */
function startCopy(workspacePath: string) {
  const copy = copies.find((candidate) => candidate.workspacePath === workspacePath);
  if (copy) copy.status = 'running';
  else copies.push({ workspacePath, status: 'running' });
  return moduleHandle({ workspacePath, status: 'running' });
}

/** The host stops the copy of a project when the user closes the project, and tells nobody. */
function stopCopy(workspacePath: string) {
  for (const copy of copies) if (copy.workspacePath === workspacePath) copy.status = 'stopped';
}

beforeEach(() => {
  autoCheck = true;
  copies = [{ workspacePath: '/workspace', status: 'running' }];
  host.request.mockReset();
  host.startModule.mockReset();
  host.getState.mockReset();
  host.getState.mockImplementation((_extensionId: string, _moduleId: string, workspacePath: string) => {
    const copy = copies.find((candidate) => candidate.workspacePath === workspacePath);
    return copy && moduleHandle(copy).state;
  });
  host.list.mockReset();
  host.list.mockImplementation(() => copies.map(moduleHandle));
  saveList.mockReset();
  onListChanged.mockReset();
  onStatusChanged.mockReset();
  resetDetectedModelCatalogForTests();
  configureDetectedModelCatalog({
    persistence: { loadAll: () => ({ lists: [], firstSeen: [] }), saveList, saveFirstSeen: vi.fn() },
    getRetainedModelIds: () => [],
    isAutoCheckEnabled: () => autoCheck,
    onNewModels: vi.fn(),
    onListChanged,
    onStatusChanged,
  });
  getAgentProviderRegistry().__resetForTests();
  installExtensionAgentBridge({ resolveActiveWorkspacePath: () => '/workspace' });
});

afterEach(() => {
  uninstallExtensionAgentBridge();
  getAgentProviderRegistry().__resetForTests();
  resetDetectedModelCatalogForTests();
});

/** Put an agent in the real registry, as the extension scan does, and return the stored entry. */
function registerAgent(
  status: AgentProviderStatus = 'active',
  contribution: Partial<AiAgentProviderContribution> = {},
  version = '1.2.0'
): AgentProviderEntry {
  getAgentProviderRegistry().register({
    extensionId: EXTENSION,
    contributionId: PROVIDER,
    manifest: {
      id: EXTENSION,
      name: 'Acme',
      version,
      contributions: { backendModules: [{ id: 'acme-server' }] },
    } as unknown as ExtensionManifest,
    contribution: {
      id: PROVIDER,
      displayName: 'Acme Agent',
      platform: 'acme',
      backendModuleId: 'acme-server',
      modelDiscovery: 'dynamic',
      models: [],
      ...contribution,
    },
    backendModuleId: 'acme-server',
    extensionPath: '/extensions/acme',
    status,
  });
  return getAgentProviderRegistry().get(EXTENSION, PROVIDER)!;
}

/**
 * The extension answers `listModels` with these models, and every other call with nothing. The host
 * refuses a call for a workspace where no copy of the module runs, with its own text.
 */
function extensionLists(...models: unknown[]): void {
  host.request.mockImplementation(async ({ method, workspacePath }: { method: string; workspacePath: string }) => {
    if (!runs(workspacePath)) {
      throw new Error(`[PrivilegedExtensionHost] module not running: ${EXTENSION}/acme-server`);
    }
    return method === 'listModels' ? models : undefined;
  });
}

/** Wait until a check that started in the background has ended. */
const checkEnds = () =>
  vi.waitFor(() => {
    const { checking, checkedAt } = getCatalogState(PROVIDER).status;
    expect(checking).toBe(false);
    expect(checkedAt).not.toBeNull();
  });

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const alpha = { id: 'alpha', name: 'Alpha' };
const beta = { id: 'beta', name: 'Beta' };

describe('getAgentProviderModels', () => {
  it('gives the manifest models of a static agent, even when the catalog holds a list for it', () => {
    const entry = registerAgent('active', {
      modelDiscovery: 'static',
      models: [{ id: 'acme-agent:fast', name: 'Fast' }],
    });
    recordReportedList(PROVIDER, [{ rowId: 'acme-agent:live', model: 'live', displayName: 'Live' }], {
      cacheKey: 'key',
      persist: false,
    });

    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:fast', name: 'Fast' }]);
  });

  it.each([
    ['missing', undefined],
    ['unknown', 'someday'],
  ])('counts a %s modelDiscovery as static', (_label, modelDiscovery) => {
    const entry = registerAgent('active', {
      modelDiscovery: modelDiscovery as never,
      models: [{ id: 'acme-agent:fast', name: 'Fast' }],
    });
    recordReportedList(PROVIDER, [{ rowId: 'acme-agent:live', model: 'live', displayName: 'Live' }], {
      cacheKey: 'key',
      persist: false,
    });

    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:fast', name: 'Fast' }]);
  });

  it('gives a static agent with no models an empty list, not a default row', () => {
    const entry = registerAgent('active', { modelDiscovery: 'static', models: undefined as never });

    expect(getAgentProviderModels(entry)).toEqual([]);
  });

  it('gives the manifest models of a dynamic agent before its first check', () => {
    const entry = registerAgent('registered', { models: [{ id: 'acme-agent:fast', name: 'Fast' }] });

    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:fast', name: 'Fast' }]);
  });

  it('gives one default row when a dynamic agent has no manifest models, so the first session can start', () => {
    const entry = registerAgent('registered', { models: [] });

    // The row id names the provider, as every picker id does: a session reads its provider from it.
    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:default', name: 'Acme Agent (default)' }]);
  });

  it('names the default row after the provider id when the manifest has no display name', () => {
    const entry = registerAgent('registered', { displayName: '' });

    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:default', name: 'acme-agent (default)' }]);
  });

  it('gives the detected list of a dynamic agent after a check, not its manifest models', () => {
    const entry = registerAgent('active', { models: [{ id: 'acme-agent:fast', name: 'Fast' }] });
    recordReportedList(
      PROVIDER,
      [
        { rowId: 'acme-agent:alpha', model: 'alpha', displayName: 'Alpha' },
        { rowId: 'acme-agent:beta', model: 'beta', displayName: 'Beta' },
      ],
      { cacheKey: 'key', persist: false }
    );

    expect(getAgentProviderModels(entry)).toEqual([
      { id: 'acme-agent:alpha', name: 'Alpha' },
      { id: 'acme-agent:beta', name: 'Beta' },
    ]);
  });
});

describe('the model source of a dynamic agent', () => {
  it('starts a check at once without waiting for the extension, and lists what it reports', async () => {
    const entry = registerAgent();
    let answer!: (models: unknown) => void;
    const reply = new Promise((resolve) => (answer = resolve));
    host.request.mockImplementation(() => reply);

    registerAgentProviderModelSource(entry, __getBridgeForTests());
    try {
      // The call came back while the extension had not answered.
      expect(hasDetectionSource(PROVIDER)).toBe(true);
      expect(getCatalogState(PROVIDER).status.checking).toBe(true);
      expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:default', name: 'Acme Agent (default)' }]);
      await vi.waitFor(() => expect(host.request).toHaveBeenCalledTimes(1));
    } finally {
      // A reply that never comes would hold the catalog's queue of background checks for the next tests.
      answer([alpha]);
    }
    await checkEnds();

    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:alpha', name: 'Alpha' }]);
  });

  it('asks the extension through the host, for its own module, with a time limit and no permission', async () => {
    const entry = registerAgent();
    extensionLists(alpha);

    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    expect(host.request).toHaveBeenCalledTimes(1);
    expect(host.request).toHaveBeenCalledWith({
      extensionId: EXTENSION,
      moduleId: 'acme-server',
      workspacePath: '/workspace',
      method: 'listModels',
      params: {},
      requiredPermission: null,
      timeoutMs: 10_000,
    });
    expect(host.startModule).not.toHaveBeenCalled();
  });

  it('records each model under the provider id, and saves the list under the extension id and version', async () => {
    const entry = registerAgent('active', {}, '1.2.0');
    extensionLists(alpha, beta);

    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    expect(getCatalogState(PROVIDER).models).toEqual([
      { rowId: 'acme-agent:alpha', model: 'alpha', displayName: 'Alpha' },
      { rowId: 'acme-agent:beta', model: 'beta', displayName: 'Beta' },
    ]);
    expect(saveList).toHaveBeenCalledTimes(1);
    expect(saveList).toHaveBeenCalledWith(
      expect.objectContaining({ provider: PROVIDER, cacheKey: 'com.acme.agents@1.2.0' })
    );
  });

  it('reads the extension version at each check, so an update gets a new cache key', async () => {
    const entry = registerAgent('active', {}, '1.2.0');
    extensionLists(alpha);
    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    registerAgent('active', {}, '2.0.0');
    await checkProvider(PROVIDER);

    expect(saveList).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: PROVIDER, cacheKey: 'com.acme.agents@2.0.0' })
    );
  });

  it('keeps one provider prefix when the extension already lists prefixed ids', async () => {
    const entry = registerAgent();
    extensionLists({ id: 'acme-agent:alpha', name: 'Alpha' });

    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    expect(getCatalogState(PROVIDER).models).toEqual([
      { rowId: 'acme-agent:alpha', model: 'acme-agent:alpha', displayName: 'Alpha' },
    ]);
  });

  it.each([
    [
      'the same id twice',
      [
        { id: 'alpha', name: 'Alpha' },
        { id: 'alpha', name: 'Alpha again' },
      ],
    ],
    [
      'an id with and without the provider prefix',
      [
        { id: 'alpha', name: 'Alpha again' },
        { id: 'acme-agent:alpha', name: 'Alpha' },
      ],
    ],
    [
      'the same name with and without the provider prefix',
      [
        { id: 'alpha', name: 'Alpha' },
        { id: 'acme-agent:alpha', name: 'Alpha' },
      ],
    ],
  ])('lists one row when the extension lists %s, whatever the order of its reply', async (_label, rows) => {
    const entry = registerAgent();
    extensionLists(...rows);
    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    extensionLists(...[...rows].reverse());
    const second = await checkProvider(PROVIDER);

    // The picker keys its rows by the id, so one id is one row.
    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:alpha', name: 'Alpha' }]);
    // The reply in the other order gives the same row, so the second check finds no change.
    expect(second.changed).toBe(false);
  });

  it('drops a row that has no model id, with or without the provider prefix', async () => {
    const entry = registerAgent();
    extensionLists(
      { id: '', name: 'No id' },
      { id: 'acme-agent:', name: 'Prefix only' },
      { id: 'acme-agent:  ', name: 'Prefix and spaces' },
      { id: '  ', name: 'Spaces only' },
      alpha
    );

    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    // Such an id does not parse as `<provider id>:<model>`, so a session that picked it would start with another provider.
    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:alpha', name: 'Alpha' }]);
  });

  it('fails the check when no row has a model id, and keeps the list in use', async () => {
    const entry = registerAgent();
    extensionLists(alpha);
    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    extensionLists({ id: 'acme-agent:', name: 'Prefix only' });
    const second = await checkProvider(PROVIDER);

    expect(second.changed).toBe(false);
    expect(second.state.status).toMatchObject({ state: 'check-failed' });
    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:alpha', name: 'Alpha' }]);
  });

  it('returns the models in one fixed order, so a second check that lists them differently reports no change', async () => {
    const entry = registerAgent();
    extensionLists(beta, alpha);
    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();
    expect(getAgentProviderModels(entry).map((model) => model.id)).toEqual(['acme-agent:alpha', 'acme-agent:beta']);

    extensionLists(alpha, beta);
    const second = await checkProvider(PROVIDER);

    expect(second.changed).toBe(false);
    // Only the first check found a new list.
    expect(onListChanged).toHaveBeenCalledTimes(1);
    expect(onListChanged).toHaveBeenCalledWith(PROVIDER);
  });

  it('never calls the extension for an agent that is not active, and never starts its module', async () => {
    const entry = registerAgent('pending-consent');

    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    expect(host.request).not.toHaveBeenCalled();
    expect(host.startModule).not.toHaveBeenCalled();
    expect(getCatalogState(PROVIDER).status).toMatchObject({
      state: 'check-failed',
      message: 'The extension agent is not running',
    });
    // The picker keeps what it had.
    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:default', name: 'Acme Agent (default)' }]);
  });

  it.each([
    ['an extension with no listModels method', 'Unknown method: listModels', 'The extension does not list its models'],
    [
      'a module that is not running',
      '[PrivilegedExtensionHost] module not running: com.acme.agents/acme-server',
      'The extension is not running',
    ],
    [
      'an extension that does not answer in time',
      '[PrivilegedExtensionHost] com.acme.agents/acme-server did not answer listModels within 10000ms',
      'The extension did not answer within 10 seconds',
    ],
    // The extension's own message stays as it is. Only the two texts of the host change.
    ['an extension that fails with its own message', 'The vendor API did not answer', 'The vendor API did not answer'],
  ])('fails the check with a plain message for %s', async (_label, thrown, message) => {
    const entry = registerAgent();
    host.request.mockRejectedValue(new Error(thrown));

    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    expect(getCatalogState(PROVIDER).status).toMatchObject({ state: 'check-failed', message });
  });

  it('fails the check when the extension returns models the app cannot read, and keeps the list in use', async () => {
    const entry = registerAgent();
    extensionLists(alpha);
    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();

    extensionLists({ id: 7 }, { name: 'No id' });
    const second = await checkProvider(PROVIDER);

    expect(second.changed).toBe(false);
    expect(second.state.status).toMatchObject({
      state: 'check-failed',
      message: 'The extension returned models in a format the app cannot read',
    });
    expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:alpha', name: 'Alpha' }]);
  });

  it('checks again at each activation, and not while auto-check is off, although a click still checks', async () => {
    const entry = registerAgent();
    extensionLists(alpha);

    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await checkEnds();
    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await vi.waitFor(() => expect(host.request).toHaveBeenCalledTimes(2));
    await checkEnds();

    autoCheck = false;
    host.request.mockClear();
    registerAgentProviderModelSource(entry, __getBridgeForTests());
    await settle();
    expect(host.request).not.toHaveBeenCalled();

    await checkProvider(PROVIDER);
    expect(host.request).toHaveBeenCalledTimes(1);
  });

  // A picker read asks for a new check when the last one is more than an hour old, as the
  // Claude providers do. The read does not wait for it.
  describe('on a read of its models', () => {
    const HOUR = 60 * 60 * 1000;
    /** The clock jumps ahead, so the last check of the agent is older than the hour. */
    const clockJumps = (ms: number) => {
      const now = Date.now();
      return vi.spyOn(Date, 'now').mockReturnValue(now + ms);
    };

    it('asks for a new check when the last one is more than an hour old, and not before', async () => {
      const entry = registerAgent();
      extensionLists(alpha);
      registerAgentProviderModelSource(entry, __getBridgeForTests());
      await checkEnds();
      expect(host.request).toHaveBeenCalledTimes(1);

      getAgentProviderModels(entry);
      await settle();
      expect(host.request).toHaveBeenCalledTimes(1);

      const clock = clockJumps(HOUR + 1000);
      try {
        // The read comes back at once with the list in use. The check runs behind it.
        expect(getAgentProviderModels(entry)).toEqual([{ id: 'acme-agent:alpha', name: 'Alpha' }]);
        await vi.waitFor(() => expect(host.request).toHaveBeenCalledTimes(2));
      } finally {
        clock.mockRestore();
      }
      await checkEnds();
    });

    it('asks for no check while auto-check is off', async () => {
      const entry = registerAgent();
      extensionLists(alpha);
      registerAgentProviderModelSource(entry, __getBridgeForTests());
      await checkEnds();
      autoCheck = false;

      const clock = clockJumps(HOUR + 1000);
      try {
        getAgentProviderModels(entry);
        await settle();
      } finally {
        clock.mockRestore();
      }

      expect(host.request).toHaveBeenCalledTimes(1);
    });

    it('asks for no check for an agent that is not active', async () => {
      const entry = registerAgent('pending-consent');
      registerAgentProviderModelSource(entry, __getBridgeForTests());
      await checkEnds();
      const { checkedAt } = getCatalogState(PROVIDER).status;

      const clock = clockJumps(HOUR + 1000);
      try {
        getAgentProviderModels(entry);
        await settle();
      } finally {
        clock.mockRestore();
      }

      expect(getCatalogState(PROVIDER).status.checkedAt).toBe(checkedAt);
      expect(host.request).not.toHaveBeenCalled();
    });
  });
});

describe('when an extension agent becomes active', () => {
  const initialize = () =>
    __getBridgeForTests().initialize({
      extensionId: EXTENSION,
      contributionId: PROVIDER,
      sessionId: 'session-1',
      config: {} as never,
    });

  beforeEach(() => {
    // The host runs a copy of the module in each workspace that it starts, and in no other.
    copies = [];
    host.startModule.mockImplementation(async ({ workspacePath }: { workspacePath: string }) =>
      startCopy(workspacePath)
    );
  });

  it('starts a model check for a dynamic agent', async () => {
    registerAgent('registered');
    extensionLists(alpha);

    await initialize();
    await checkEnds();

    expect(getAgentProviderRegistry().get(EXTENSION, PROVIDER)?.status).toBe('active');
    expect(getCatalogState(PROVIDER).models).toEqual([
      { rowId: 'acme-agent:alpha', model: 'alpha', displayName: 'Alpha' },
    ]);
  });

  it('announces the agent while auto-check is off, when the registry already says that it runs', async () => {
    autoCheck = false;
    registerAgent('registered');
    const announced: (string | undefined)[] = [];
    onStatusChanged.mockImplementation(() => {
      announced.push(getAgentProviderRegistry().get(EXTENSION, PROVIDER)?.status);
    });

    await initialize();
    await settle();

    expect(onStatusChanged).toHaveBeenCalledWith(PROVIDER);
    expect(announced).toEqual(['active']);
  });

  it('starts no check and registers no source for a static agent', async () => {
    registerAgent('registered', { modelDiscovery: 'static', models: [{ id: 'acme-agent:fast', name: 'Fast' }] });
    extensionLists(alpha);

    await initialize();
    await settle();

    expect(getAgentProviderRegistry().get(EXTENSION, PROVIDER)?.status).toBe('active');
    expect(hasDetectionSource(PROVIDER)).toBe(false);
    expect(host.request.mock.calls.map(([call]) => call.method)).toEqual(['initialize']);
  });

  it('asks the module in the workspace where it started, and not in the window that has the focus now', async () => {
    let focused = '/workspace-a';
    installExtensionAgentBridge({ resolveActiveWorkspacePath: () => focused });
    registerAgent('registered');
    extensionLists(alpha);

    await initialize();
    await checkEnds();
    // The user moves to another project and clicks "Check now" there.
    focused = '/workspace-b';
    host.request.mockClear();
    await checkProvider(PROVIDER);

    expect(host.request).toHaveBeenCalledTimes(1);
    expect(host.request).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'listModels', workspacePath: '/workspace-a' })
    );
  });

  describe('and the host stops a copy of its module', () => {
    let focused: string | null = null;
    const startIn = async (workspacePath: string) => {
      focused = workspacePath;
      await initialize();
    };
    const checkNow = () => {
      host.request.mockClear();
      return checkProvider(PROVIDER);
    };
    const asksOnly = (workspacePath: string) => {
      expect(host.request).toHaveBeenCalledTimes(1);
      expect(host.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'listModels', workspacePath }));
    };

    beforeEach(() => {
      focused = null;
      // Only the checks of the test ask the host. A check at each start would add requests.
      autoCheck = false;
      installExtensionAgentBridge({ resolveActiveWorkspacePath: () => focused });
      registerAgent('registered');
      extensionLists(alpha);
    });

    it('asks the copy that runs, when the module was reused and the project of its last start closed', async () => {
      await startIn('/workspace-a');
      await startIn('/workspace-b');
      // The user goes back to project A. A copy runs there, so the bridge reuses it and starts nothing.
      await startIn('/workspace-a');
      stopCopy('/workspace-b');

      const result = await checkNow();

      asksOnly('/workspace-a');
      expect(result.state.status.state).not.toBe('check-failed');
      expect(getCatalogState(PROVIDER).models).toEqual([
        { rowId: 'acme-agent:alpha', model: 'alpha', displayName: 'Alpha' },
      ]);
    });

    it('asks the copy that runs, when the project of the last start closed and no window is open', async () => {
      await startIn('/workspace-a');
      await startIn('/workspace-b');
      stopCopy('/workspace-b');
      focused = null;

      const result = await checkNow();

      asksOnly('/workspace-a');
      expect(result.state.status.state).not.toBe('check-failed');
      expect(getCatalogState(PROVIDER).models).toEqual([
        { rowId: 'acme-agent:alpha', model: 'alpha', displayName: 'Alpha' },
      ]);
    });

    it('asks the copy of the focused window before another copy, when the project of the last start closed', async () => {
      await startIn('/workspace-a');
      await startIn('/workspace-b');
      await startIn('/workspace-c');
      stopCopy('/workspace-c');
      // Copy A is first in the list of the host. The window of project B has the focus.
      focused = '/workspace-b';

      await checkNow();

      asksOnly('/workspace-b');
    });

    it('asks the copy of the last start while it runs, whatever copy the focused window shows', async () => {
      await startIn('/workspace-a');
      await startIn('/workspace-b');
      // Copy A runs too. It is first in the list of the host, and its window has the focus.
      focused = '/workspace-a';

      await checkNow();

      asksOnly('/workspace-b');
    });

    it('fails the check and asks the host nothing, when no copy runs', async () => {
      await startIn('/workspace-a');
      stopCopy('/workspace-a');

      const result = await checkNow();

      expect(host.request).not.toHaveBeenCalled();
      expect(result.state.status).toMatchObject({ state: 'check-failed', message: 'The extension is not running' });
    });
  });

  it.each([
    ['a start that the user declined', { status: 'denied', reason: 'declined' }, 'denied'],
    ['a start that waits for trust in the workspace', { status: 'awaiting-trust' }, 'registered'],
    ['a start that waits for consent', { status: 'awaiting-consent' }, 'registered'],
    ['a start that crashes', { status: 'crashed', exitCode: 1 }, 'registered'],
    ['a start that ends in a state the bridge does not expect', { status: 'starting' }, 'registered'],
    // The host refuses the start itself, for example when it cannot spawn the process.
    ['a start that the host refuses', new Error('spawn failed'), 'registered'],
  ])('starts no check and registers no source for %s', async (_label, state, status) => {
    registerAgent('registered');
    if (state instanceof Error) host.startModule.mockRejectedValue(state);
    else host.startModule.mockResolvedValue({ state });

    await expect(initialize()).rejects.toThrow();
    await settle();

    expect(getAgentProviderRegistry().get(EXTENSION, PROVIDER)?.status).toBe(status);
    expect(hasDetectionSource(PROVIDER)).toBe(false);
    expect(getCatalogState(PROVIDER).status).toMatchObject({ checking: false, checkedAt: null });
    expect(host.request).not.toHaveBeenCalled();
  });
});
