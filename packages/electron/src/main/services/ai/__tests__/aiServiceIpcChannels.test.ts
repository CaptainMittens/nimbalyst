// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { handoffContext, handoffPrompt } from '../../../../shared/commandCenterHandoff';
import { RUN_SHEET_DIR } from '../../../../shared/runSheet';
import * as extensionFs from 'fs/promises';
import { join } from 'node:path';
import { app, dialog } from 'electron';

/**
 * Channel-set gate for the AIService IPC extraction.
 *
 * `setupIpcHandlers()` was a single 2,518-line method registering 52 channels;
 * it is now nine `ipc/register*Handlers.ts` modules. Moving 400-line blocks of
 * handlers between files is exactly the edit where a dropped, renamed, or
 * double-registered channel survives review — the diff is a move, so nothing
 * looks wrong. This runs each registrar against a stub context and asserts the
 * channels it registers, so all three mistakes fail here rather than at a
 * user's keystroke.
 *
 * The 52 below is the set AIService registered before the refactor started.
 */

// vi.mock factories are hoisted above module-level consts, so the collector
// array has to be hoisted with them.
const { registered, handlers, pushChange, getProvider, senderWindow, readCatalog, listKeyModels, createProvider } = vi.hoisted(() => ({
  registered: [] as string[], handlers: new Map<string, (...args: any[]) => any>(),
  pushChange: vi.fn(), getProvider: vi.fn(),
  senderWindow: { isDestroyed: () => false, webContents: { mainFrame: {} } },
  // What the handlers that import the runtime barrel call: the registry read and the raw OpenAI list.
  readCatalog: vi.fn(), listKeyModels: vi.fn(), createProvider: vi.fn(),
}));
vi.mock('electron', async () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s:string) => Buffer.from(s),
    decryptString: (s:Buffer) => s.toString(),
  },
  dialog: { showMessageBox: vi.fn() },
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => senderWindow },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}));
vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>();
  return { ...fs, readdir: vi.fn(fs.readdir) };
});

// Only `safeHandle` is recorded. `safeOn`
// and friends are stubbed because unrelated services (NavigationHistoryService
// via WindowManager) construct singletons at module load and register through
// this module; recording those would pollute the list.
vi.mock('../../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => any) => {
    registered.push(channel);
    handlers.set(channel, handler);
  },
  safeOn: () => {},
  safeOnce: () => {},
  removeHandler: () => {},
  removeAllListeners: () => {},
  isHandlerRegistered: () => false,
}));

// Import-cost trims. Registration only stores closures, so none of these are
// reached; loading them for real costs seconds (the provider tree, node-pty,
// and WindowManager's own module-load singletons).
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  AIProvider: class {},
  OpenAICodexProvider: { normalizeModelSelection: (id: string) => id },
  ModelRegistry: { getModelsForProvider: readCatalog },
  listOpenAIChatModelsForKey: listKeyModels,
  ProviderFactory: { getProvider, createProvider },
  SessionManager: class {},
  isAskUserQuestionProvider: () => false,
}));
vi.mock('../../../utils/logger', () => ({ logger: { main: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
const {workflowDisk} = vi.hoisted(()=>({workflowDisk:{} as Record<string,unknown>}));
vi.mock('../../../utils/privateSettingsStore', () => ({ default: class {
  store: Record<string, unknown>;
  constructor(options: { name?:string; defaults?: Record<string, unknown> } = {}) { this.store = options.name==='command-center-workflows'?workflowDisk:options.defaults ?? {}; }
  get(key: string, fallback?: unknown) { return this.store[key] ?? fallback; }
  set(key: string, value: unknown) { this.store[key] = value; }
  onDidChange() { return () => {}; }
  onDidAnyChange() { return () => {}; }
} }));
vi.mock('../../../window/WindowManager', () => ({ getWindowId: () => 1, findWindowByWorkspace: vi.fn() }));
vi.mock('../../TerminalSessionManager', () => ({ getTerminalSessionManager: vi.fn() }));
vi.mock('../../../mcp/tools/backendToolHandler', () => ({ handleBackendTool: () => undefined }));
vi.mock('../../SyncManager', () => ({ getSyncProvider: () => ({ pushChange }) }));
// The normal-pipe approval test runs a real Claude provider without a backing session store.
vi.mock('@nimbalyst/runtime/ai/server/harness/getSessionHarness', () => ({
  getSessionHarness: vi.fn(async () => ({ layers: [] })),
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: vi.fn(async () => ({ provider: 'claude-code' })), updateMetadata: vi.fn() },
}));
vi.mock('../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));

import { registerInitHandlers } from '../ipc/registerInitHandlers';
import { registerSessionHandlers } from '../ipc/registerSessionHandlers';
import { registerQueuedPromptHandlers } from '../ipc/registerQueuedPromptHandlers';
import * as mcpAppShell from '../../../protocols/mcpAppShell';
import { McpAppApproval } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppActions';
import { registerInteractivePromptHandlers } from '../ipc/registerInteractivePromptHandlers';
import { registerTurnControlHandlers } from '../ipc/registerTurnControlHandlers';
import { registerSettingsHandlers } from '../ipc/registerSettingsHandlers';
import { registerModelHandlers } from '../ipc/registerModelHandlers';
import { getProviderCredentials } from '../../credentials/providerCredentials';
import * as claudeDiscovery from '../claudeModelDiscovery';
import { registerProjectSettingsHandlers } from '../ipc/registerProjectSettingsHandlers';
import { registerExtensionChatHandlers } from '../ipc/registerExtensionChatHandlers';
import { ClaudeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeProvider';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { OpenAICompatibleProvider } from '@nimbalyst/runtime/ai/server/providers/OpenAICompatibleProvider';
import { LMSTUDIO_DEFAULT_BASE_URL } from '@nimbalyst/runtime/ai/server/providers/lmStudioDefaults';
import {
  configureDetectedModelCatalog,
  getCatalogState,
  registerDetectionSource,
  resetDetectedModelCatalogForTests,
} from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import { ModelDetectionError, type FirstSeenRecord, type SavedModelList } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import type { AIModel } from '@nimbalyst/runtime/ai/server/types';
import type { ProviderConfig } from '../../../../shared/settings/keys';
import { createModelCatalogSettingsHooks } from '../modelCatalogSettings';
import type { ModelChecksDeps } from '../modelChecks';
import { windows, windowStates } from '../../../window/windowState';
import type { AIServiceContext } from '../ipc/AIServiceContext';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import * as stores from '../../RepositoryManager';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { steerDelivery, submitWhileBusy } from '../../../../renderer/components/UnifiedAI/busySendRouting';
import { SessionProcessingGuard, tryClaimAndDispatchNextQueuedPrompt, type ClaimedQueuedPrompt } from '../queuedPromptDispatcher';
import { QueueDriveService } from '../QueueDriveService';
import { getTerminalSessionManager } from '../../TerminalSessionManager';
import * as cliQueue from '../claudeCliQueueFlushSingleton';
import { flushNextClaudeCliQueuedPrompt } from '../claudeCliQueueFlush';
import { submitClaudeCliPrompt } from '../claudeCliSubmit';
import { runQueueDriveAttempt } from '../queueDriveAttempt';
import { TranscriptRuntime } from '@nimbalyst/runtime/ai/server/transcript/TranscriptRuntime';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { registerExtensionTools, unregisterExtensionTools } from '../../../mcp/mcpWorkspaceResolver';
import { setExtensionEnabled } from '../../../utils/store';
import { AnalyticsService } from '../../analytics/AnalyticsService';
import { AIService } from '../AIService';
import { logger } from '../../../utils/logger';
import { resetPushOutcomeWarnings } from '@nimbalyst/runtime/sync/pushOutcome';
import { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import { mcpAppRecords } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppCapture';
import { beginSessionStop, sessionStopGeneration } from '../sessionStopGeneration';
import { getRunSheetSession } from '../../runSheet/runSheetService';
import { setQueuePaused } from '../queuePause';
vi.mock('../../runSheet/runSheetService', () => ({getRunSheetSession: vi.fn()}));

/**
 * A context whose every member throws when called. Registration must only
 * store handler closures, never invoke the service — if a registrar reaches
 * into `ctx` at registration time, that is a behavior change from the inlined
 * version and this fails loudly.
 */
const stubContext = new Proxy({} as AIServiceContext, {
  get: (_target, prop) => () => {
    throw new Error(`ctx.${String(prop)} must not be called during registration`);
  },
});

const EXPECTED_CHANNELS: Record<string, string[]> = {
  registerInitHandlers: [
    'ai:hasApiKey',
    'ai:initialize',
  ],
  registerSessionHandlers: [
    'ai:remoteWorkspaceContext',
    'ai:remoteHosts',
    'ai:localDeviceName',
    'ai:createRemoteSession',
    'ai:loadRemoteDraft',
    'ai:saveRemoteDraft',
    'ai:watchRemoteSession',
    'ai:unwatchRemoteSession',
    'ai:queueRemotePrompt',
    'ai:cancelRemoteSession',
    'ai:createSession',
    'ai:recordPendingSubmission',
    'ai:sendMessage',
    'ai:getSessions',
    'ai:getSessionList',
    'ai:loadSession',
    'ai:clearSession',
    'ai:updateSessionMessages',
    'ai:updateSessionMetadata',
    'ai:saveDraftInput',
    'ai:cleanupEmptyMessages',
    'ai:deleteSession',
    'ai:advance-diff-baseline',
  ],
  registerQueuedPromptHandlers: [
    'ai:claimQueuedPrompt',
    'ai:completeQueuedPrompt',
    'ai:failQueuedPrompt',
    'ai:listPendingPrompts',
    'ai:createQueuedPrompt',
    'ai:command-center-handoff',
    'ai:command-center-automation',
    'ai:queueExtensionPanelMessage',
    'mcp-app:message',
    'ai:queueExtensionWidgetMessage',
    'ai:deleteQueuedPrompt',
    'ai:triggerQueueProcessing',
  ],
  registerInteractivePromptHandlers: [
    'ai:exitPlanModeConfirmResponse',
    'claude-code:answer-question',
    'claude-code:cancel-question',
    'claude-code:answer-tool-permission',
    'claude-code:cancel-tool-permission',
  ],
  registerTurnControlHandlers: [
    'ai:command-center-control',
    'ai:session-harness',
    'ai:cancelRequest',
    'ai:interruptCurrentTurn',
    'ai:steerCurrentTurn',
    'ai:compactSession',
    'ai:harness-stop',
    'ai:harness-resume',
    'ai:harness-status',
  ],
  registerSettingsHandlers: [
    'agent-readiness:get',
    'agent-readiness:refresh',
    'agent-readiness:claude-sign-in-start',
    'agent-readiness:claude-sign-in-submit-code',
    'agent-readiness:claude-sign-in-cancel',
    'agent-readiness:claude-sign-in-get',
    'agent-readiness:sign-in-event',
    'ai:getHeadlessAgentAvailability',
    'ai:getSettings',
    'ai:saveSettings',
    'ai:testConnection',
  ],
  registerModelHandlers: [
    'ai:getAllModels',
    'ai:clearModelCache',
    'ai:refreshSessionProvider',
    'ai:getAgentWorkflows',
    'ai:getSlashCommands',
    'ai:getModels',
    'ai:getModelSourceStatuses',
    'ai:markModelPicked',
    'mcp:applyDiff:result',
  ],
  registerProjectSettingsHandlers: [
    'ai:getProjectSettings',
    'ai:getProjectTrackerAutomation',
    'ai:saveProjectTrackerAutomation',
    'ai:saveProjectSettings',
    'ai:getEffectiveSettings',
    'ai:clearProjectSettings',
  ],
  registerExtensionChatHandlers: [
    'extensions:ai-send-prompt',
    'extensions:ai-call-backend-tool',
    'extensions:ai-list-models',
    'extensions:ai-chat-completion',
    'extensions:ai-chat-completion-stream-start',
    'extensions:ai-chat-completion-stream-abort',
  ],
};

const REGISTRARS: Record<string, (ctx: AIServiceContext) => void> = {
  registerInitHandlers,
  registerSessionHandlers,
  registerQueuedPromptHandlers,
  registerInteractivePromptHandlers,
  registerTurnControlHandlers,
  registerSettingsHandlers,
  registerModelHandlers,
  registerProjectSettingsHandlers,
  registerExtensionChatHandlers,
};

describe('AIService IPC registrars', () => {
  beforeEach(() => {
    registered.length = 0;
  });

  it('only scans Claude on request and shares new models between Settings and the filtered chat catalog', async () => {
    const credentials = vi.spyOn(getProviderCredentials(), 'availableKeys').mockReturnValue({ anthropic: 'test-key' });
    const discover = vi.spyOn(claudeDiscovery, 'discoverClaudeModels').mockImplementation(async provider =>
      ['a', 'b'].map(name => ({
        provider, name, id: provider === 'claude' ? 'claude:claude-mythos-' + name : 'claude-code:custom/claude-mythos-' + name,
      })));
    const measure = vi.spyOn(claudeDiscovery, 'discoverClaudeWindows').mockResolvedValue(
      new Map([['claude-mythos-a', 1_000_000], ['claude-mythos-b', 200_000]]));
    // The model detection of Claude Chat would call the real API with the test key.
    const chatList = vi.spyOn(ClaudeProvider, 'getModels').mockResolvedValue([]);
    const settings = {
      claude: { enabled: true }, 'claude-code': { enabled: true, hiddenModels: ['claude-code:custom/claude-mythos-b'] },
      'antigravity-gemini-agent': { enabled: false }, 'cursor-agent': { enabled: false }, 'grok-build': { enabled: false },
    };
    try {
      registerModelHandlers({ getNormalizedProviderSettings: () => settings } as unknown as AIServiceContext);
      const all = handlers.get('ai:getAllModels')!;
      const event = { sender: senderWindow.webContents };
      await all(event);
      expect(discover).not.toHaveBeenCalled();
      expect(measure).not.toHaveBeenCalled();
      const scan = await all(event, { discover: true });
      expect(discover).toHaveBeenCalledWith('claude', 'test-key');
      expect(discover).toHaveBeenCalledWith('claude-code', undefined);
      expect(scan.scanWarnings).toEqual([]);
      for (const provider of ['claude', 'claude-code']) {
        expect(scan.grouped[provider].filter((m: { id: string }) => m.id.includes('mythos-'))).toHaveLength(2);
      }
      const chat = await handlers.get('ai:getModels')!(event);
      const measured = expect.objectContaining({ id: 'claude-code:custom/claude-mythos-a', name: 'a (1M)', contextWindow: 1_000_000 });
      expect(scan.grouped['claude-code']).toContainEqual(measured);
      expect(chat.grouped['claude-code']).toContainEqual(measured);
      expect(measure).toHaveBeenCalledTimes(1);
      expect(chat.grouped['claude-code']).not.toContainEqual(expect.objectContaining({ id: 'claude-code:custom/claude-mythos-b' }));
      expect(discover).toHaveBeenCalledTimes(2);
    } finally {
      ModelRegistry.clearCache();
      ModelRegistry.resetClaudeScansForTests();
      chatList.mockRestore();
      discover.mockRestore();
      measure.mockRestore();
      credentials.mockRestore();
    }
  });

  it('starts each extension prompt with the concrete model from that run, including when only the model is set', async () => {
    const createSession = vi.fn(async () => ({ id: 's1' }));
    const catalog = vi.spyOn(ModelRegistry, 'getModelsForProvider')
      .mockResolvedValueOnce([{ id: 'openai-codex:gpt-6-sol', provider: 'openai-codex', name: 'Sol' }])
      .mockResolvedValueOnce([{ id: 'openai-codex:gpt-6.2-sol', provider: 'openai-codex', name: 'Sol' }]);
    windowStates.set(1, { workspacePath: '/ws' } as never);
    try {
      registerExtensionChatHandlers({
        sessionManager: { createSession }, isProviderEnabledForWorkspace: () => true,
        getNormalizedProviderSettings: () => ({}), getApiKeyForProvider: vi.fn(),
        getProviderSetting: vi.fn(), sendMessageHandler: vi.fn(),
      } as unknown as AIServiceContext);
      const send = handlers.get('extensions:ai-send-prompt')!;
      const options = { prompt: 'Check.', workspacePath: '/ws', model: 'openai-codex:gpt-sol' };
      for (const version of ['6', '6.2']) {
        await send({ sender: { isDestroyed: () => false, send: vi.fn() } }, options);
        expect(createSession).toHaveBeenLastCalledWith('openai-codex', undefined, '/ws',
          expect.objectContaining({ model: `gpt-${version}-sol` }), `openai-codex:gpt-${version}-sol`, 'session');
      }
      expect(options.model).toBe('openai-codex:gpt-sol');
    } finally {
      windowStates.delete(1);
      catalog.mockRestore();
    }
  });

  it.each([
    ['the address in the LM Studio settings', { baseUrl: 'http://lm.test:1' }, 'http://lm.test:1'],
    ['the default address when the settings have none', {}, LMSTUDIO_DEFAULT_BASE_URL],
  ])('lists and runs LM Studio models for extensions at %s', async (_name, lmstudio, address) => {
    vi.spyOn(getProviderCredentials(), 'availableKeys').mockReturnValue({});
    readCatalog.mockReset().mockResolvedValue([{ id: 'lmstudio:local', provider: 'lmstudio', name: 'Local' }]);
    const initialize = vi.fn().mockRejectedValue(new Error('stop here'));
    createProvider.mockReturnValue({ initialize });
    registerExtensionChatHandlers({
      getNormalizedProviderSettings: () => ({ claude: { enabled: false }, openai: { enabled: false }, lmstudio }),
      getSettingsStore: () => ({ get: (_key: string, fallback: unknown) => fallback }),
      isProviderEnabledForWorkspace: () => true, getApiKeyForProvider: () => 'not-required',
    } as unknown as AIServiceContext);

    expect(await handlers.get('extensions:ai-list-models')!({})).toEqual([{ id: 'lmstudio:local', provider: 'lmstudio', name: 'Local' }]);
    expect(readCatalog.mock.calls).toEqual([['lmstudio', undefined, undefined, address]]);

    await expect(handlers.get('extensions:ai-chat-completion')!({}, {
      model: 'lmstudio:local', messages: [{ role: 'user', content: 'Hi' }],
    })).rejects.toThrow('stop here');
    expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: address }));
  });

  for (const [name, register] of Object.entries(REGISTRARS)) {
    it(`${name} registers exactly its documented channels`, () => {
      register(stubContext);
      expect(registered).toEqual(EXPECTED_CHANNELS[name]);
    });
  }

  it('registers all channels across the modules, with no duplicates', () => {
    for (const register of Object.values(REGISTRARS)) {
      register(stubContext);
    }
    expect(registered).toHaveLength(83);
    expect(new Set(registered).size).toBe(83);
  });
});

describe('model catalog handlers', () => {
  const now = Date.now();
  const savedLists: SavedModelList[] = [
    {
      version: 1,
      provider: 'claude-code',
      cacheKey: 'claude 2.1.0 subscription',
      refreshedAt: now,
      models: [
        { rowId: 'claude-code:opus', model: 'opus', displayName: 'Opus' },
        { rowId: 'claude-code:opus-5', model: 'opus-5', displayName: 'Opus 5' },
      ],
    },
    {
      version: 1,
      provider: 'copilot-cli',
      cacheKey: 'copilot 1.0.0',
      refreshedAt: now,
      models: [{ rowId: 'copilot-cli:gpt-6', model: 'gpt-6', displayName: 'GPT 6' }],
    },
  ];
  // `opus` came with the silent first check. `opus-5` appeared a moment ago and nobody picked it yet.
  const firstSeen: FirstSeenRecord = {
    version: 1,
    provider: 'claude-code',
    firstSeen: { 'claude-code:opus': 0, 'claude-code:opus-5': now },
    picked: [],
    names: { 'claude-code:opus': 'Opus', 'claude-code:opus-5': 'Opus 5', 'claude-code:retired': 'Retired model' },
  };
  // What the user uses. The tool no longer lists `retired`. `copilot-cli:gpt` is the "Latest" row of GPT 6.
  const retained: Record<string, string[]> = {
    'claude-code': ['claude-code:retired'],
    'copilot-cli': ['copilot-cli:gpt'],
    opencode: ['opencode:gone'],
  };
  const claudeRows = [
    { id: 'claude-code:opus', name: 'Opus', provider: 'claude-code' },
    { id: 'claude-code:opus-5', name: 'Opus 5', provider: 'claude-code' },
  ] as const;
  let providerSettings: Record<string, unknown>;
  // What the catalog asks for the models that the user uses. Most tests give it the
  // fixed answer above. The tests about the settings rules put the real hooks here.
  let retainedIds: (provider: string) => string[];
  // What `ai:clearModelCache` uses to decide which providers to check.
  let checksDeps: ModelChecksDeps;
  const ctx = {
    getNormalizedProviderSettings: () => providerSettings,
    getModelChecksDeps: () => checksDeps,
  } as unknown as AIServiceContext;

  function useRealSettingsHooks(defaultModel: string) {
    retainedIds = createModelCatalogSettingsHooks({
      getDefaultModel: () => defaultModel,
      getProviderConfig: (provider) => providerSettings[provider] as ProviderConfig | undefined,
      saveProviderConfig: vi.fn(),
    }).getRetainedModelIds;
  }

  beforeEach(() => {
    providerSettings = {};
    retainedIds = (provider) => retained[provider] ?? [];
    configureDetectedModelCatalog({
      persistence: { loadAll: () => ({ lists: savedLists, firstSeen: [firstSeen] }), saveList: vi.fn(), saveFirstSeen: vi.fn() },
      getRetainedModelIds: (provider) => retainedIds(provider),
      isAutoCheckEnabled: () => false,
      onNewModels: vi.fn(),
      onListChanged: vi.fn(),
      onStatusChanged: vi.fn(),
    });
    registerModelHandlers(ctx);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDetectedModelCatalogForTests();
  });

  it.each(['ai:getModels', 'ai:getAllModels'])(
    '%s tags a new model, keeps a model the user uses but the tool dropped, and leaves a provider without a detected list as it was',
    async (channel) => {
      const opencodeRows = [{ id: 'opencode:turbo', name: 'Turbo', provider: 'opencode' }] as const;
      providerSettings = { opencode: { enabled: true } };
      vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([...claudeRows, ...opencodeRows]);

      const response = await handlers.get(channel)!({ sender: {} });

      expect(response.success).toBe(true);
      expect(response.grouped['claude-code']).toEqual([
        { id: 'claude-code:opus', name: 'Opus', provider: 'claude-code' },
        { id: 'claude-code:opus-5', name: 'Opus 5', provider: 'claude-code', isNew: true },
        { id: 'claude-code:retired', name: 'Retired model', provider: 'claude-code', unavailable: true },
      ]);
      expect(response.grouped.opencode).toEqual(opencodeRows);
      // The flat list holds the offered rows only, as it did before the catalog.
      // Its readers treat every row in it as a real model.
      expect(response.models.map((model: { id: string }) => model.id)).toEqual([
        'claude-code:opus',
        'claude-code:opus-5',
        'opencode:turbo',
      ]);
    }
  );

  // The picker adds a "Latest" row for a versioned model. A default model that
  // is that row is offered, so the catalog must not mark it as gone.
  it('ai:getModels does not mark a "Latest" row that the user uses as no longer offered', async () => {
    providerSettings = { 'copilot-cli': { enabled: true } };
    vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([
      { id: 'copilot-cli:gpt-6', name: 'GPT 6', provider: 'copilot-cli' },
    ]);

    const response = await handlers.get('ai:getModels')!({ sender: {} });

    expect(response.grouped['copilot-cli']).toEqual([
      { id: 'copilot-cli:gpt-6', name: 'GPT 6', provider: 'copilot-cli' },
      { id: 'copilot-cli:gpt', name: 'Latest (GPT 6)', provider: 'copilot-cli', resolvedModelId: 'copilot-cli:gpt-6' },
    ]);
  });

  // `listEnabledModels` puts the "Latest" rows after the rows of every provider.
  // The flat list keeps that order, as it did before the catalog.
  it('ai:getModels returns the flat list as listEnabledModels built it', async () => {
    providerSettings = { 'copilot-cli': { enabled: true }, opencode: { enabled: true } };
    vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([
      { id: 'copilot-cli:gpt-6', name: 'GPT 6', provider: 'copilot-cli' },
      { id: 'opencode:turbo', name: 'Turbo', provider: 'opencode' },
    ]);

    const response = await handlers.get('ai:getModels')!({ sender: {} });

    expect(response.models.map((model: { id: string }) => model.id)).toEqual([
      'copilot-cli:gpt-6',
      'opencode:turbo',
      'copilot-cli:gpt',
    ]);
  });

  // Settings lists the rows that the tool reports, with no "Latest" rows. A default
  // model that is a "Latest" id is still offered in the pickers, so Settings must
  // not show a row that says it is gone.
  it('ai:getAllModels does not mark a "Latest" id that the user uses as no longer offered', async () => {
    providerSettings = { 'copilot-cli': { enabled: true } };
    vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([
      { id: 'copilot-cli:gpt-6', name: 'GPT 6', provider: 'copilot-cli' },
    ]);

    const response = await handlers.get('ai:getAllModels')!({ sender: {} });

    expect(response.grouped['copilot-cli']).toEqual([
      { id: 'copilot-cli:gpt-6', name: 'GPT 6', provider: 'copilot-cli' },
    ]);
  });

  // The pickers show no "Latest" row for a family without a current model. There
  // the user's id is gone, and Settings says so.
  it.each<[string, AIModel[]]>([
    ['no model of the family is offered', [{ id: 'copilot-cli:turbo', name: 'Turbo', provider: 'copilot-cli' }]],
    [
      'the only model of the family is deprecated',
      [{ id: 'copilot-cli:gpt-5', name: 'GPT 5', provider: 'copilot-cli', status: 'deprecated' }],
    ],
  ])('ai:getAllModels still marks a "Latest" id as no longer offered when %s', async (_label, rows) => {
    providerSettings = { 'copilot-cli': { enabled: true } };
    vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue(rows);

    const response = await handlers.get('ai:getAllModels')!({ sender: {} });

    expect(response.grouped['copilot-cli']).toEqual([
      ...rows,
      { id: 'copilot-cli:gpt', name: 'copilot-cli:gpt', provider: 'copilot-cli', unavailable: true },
    ]);
  });

  // The enabled list leaves `opus-5` out, so the picker does not show it while the
  // tool offers it. A "no longer offered" row for it would be false.
  it('ai:getModels shows no row for a default model that the enabled list leaves out while the tool offers it', async () => {
    providerSettings = { 'claude-code': { enabled: true, models: ['claude-code:opus'] } };
    useRealSettingsHooks('claude-code:opus-5');
    vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([...claudeRows]);

    const response = await handlers.get('ai:getModels')!({ sender: {} });

    expect(response.grouped['claude-code']).toEqual([{ id: 'claude-code:opus', name: 'Opus', provider: 'claude-code' }]);
  });

  it('ai:getModels brings back a default model that the enabled list holds when the tool no longer lists it', async () => {
    providerSettings = { 'claude-code': { enabled: true, models: ['claude-code:opus', 'claude-code:retired'] } };
    useRealSettingsHooks('claude-code:retired');
    vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([claudeRows[0]]);

    const response = await handlers.get('ai:getModels')!({ sender: {} });

    expect(response.grouped['claude-code']).toEqual([
      { id: 'claude-code:opus', name: 'Opus', provider: 'claude-code' },
      { id: 'claude-code:retired', name: 'Retired model', provider: 'claude-code', unavailable: true },
    ]);
  });

  // OpenAI lists `gpt-9` now. The user ticked only `gpt-old`, and OpenAI dropped it.
  // The enabled list then leaves out every row that OpenAI offers.
  const openAiList: SavedModelList = {
    version: 1,
    provider: 'openai',
    cacheKey: 'api|https://api.openai.com/v1',
    refreshedAt: now,
    models: [{ rowId: 'openai:gpt-9', model: 'gpt-9', displayName: 'GPT 9' }],
  };
  const openAiFirstSeen: FirstSeenRecord = {
    version: 1,
    provider: 'openai',
    firstSeen: { 'openai:gpt-9': 0 },
    picked: [],
    names: { 'openai:gpt-9': 'GPT 9', 'openai:gpt-old': 'GPT Old' },
  };

  // The status test counts the lists that `beforeEach` serves, so only these tests add the OpenAI list.
  function serveOpenAiList() {
    configureDetectedModelCatalog({
      persistence: {
        loadAll: () => ({ lists: [...savedLists, openAiList], firstSeen: [firstSeen, openAiFirstSeen] }),
        saveList: vi.fn(),
        saveFirstSeen: vi.fn(),
      },
      getRetainedModelIds: (provider) => retainedIds(provider),
      isAutoCheckEnabled: () => false,
      onNewModels: vi.fn(),
      onListChanged: vi.fn(),
      onStatusChanged: vi.fn(),
    });
  }

  // OpenAI has a key and its enabled list holds `gpt-old` only. `enabled` is the switch in Settings.
  function tickOnlyGptOld(enabled: boolean) {
    providerSettings = { openai: { enabled, models: ['openai:gpt-old'] } };
    useRealSettingsHooks('claude-code:opus');
    vi.spyOn(getProviderCredentials(), 'availableKeys').mockReturnValue({ openai: 'sk-test-key' });
    vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([
      ...claudeRows,
      { id: 'openai:gpt-9', name: 'GPT 9', provider: 'openai' },
    ]);
  }

  // The enabled filter leaves OpenAI no row, so the catalog never sees the provider
  // in the grouping step. The model in use must stay in the picker all the same.
  it('ai:getModels keeps a model that the enabled list holds, marked unavailable, when the tool no longer lists it and its provider has no other row', async () => {
    serveOpenAiList();
    tickOnlyGptOld(true);

    const response = await handlers.get('ai:getModels')!({ sender: {} });

    expect(response.grouped.openai).toEqual([
      { id: 'openai:gpt-old', name: 'GPT Old', provider: 'openai', unavailable: true },
    ]);
    // The flat list holds the offered rows only, so it has no OpenAI row.
    expect(response.models.map((model: { id: string }) => model.id)).toEqual([
      'claude-code:opus',
      'claude-code:opus-5',
    ]);
  });

  // With the built-in list the catalog keeps no row, so a provider with no row gets no group.
  it('ai:getModels adds no group for a provider that is on, has no row, and has no detected list', async () => {
    tickOnlyGptOld(true);

    const response = await handlers.get('ai:getModels')!({ sender: {} });

    expect(response.grouped).not.toHaveProperty('openai');
  });

  // A provider that is off lists no rows. The model that the user used stays out of its picker too.
  it('ai:getModels adds no group for a provider that is off, even when it has a detected list and a model that the user uses', async () => {
    serveOpenAiList();
    tickOnlyGptOld(false);

    const response = await handlers.get('ai:getModels')!({ sender: {} });

    expect(response.grouped).not.toHaveProperty('openai');
  });

  // One call decorates every provider that has a detected list, and each of them asks
  // which models the user uses. The default model sits in a settings file that is slow
  // to read, so one call reads it once. The next call reads again, so a change of the
  // default model shows at once.
  it('ai:getModels reads the default model once per call, however many providers it decorates', async () => {
    serveOpenAiList();
    let defaultModel = 'claude-code:opus';
    const getDefaultModel = vi.fn(() => defaultModel);
    retainedIds = createModelCatalogSettingsHooks({
      getDefaultModel,
      getProviderConfig: (provider) => providerSettings[provider] as ProviderConfig | undefined,
      saveProviderConfig: vi.fn(),
    }).getRetainedModelIds;
    providerSettings = { 'copilot-cli': { enabled: true }, openai: { enabled: true } };
    vi.spyOn(getProviderCredentials(), 'availableKeys').mockReturnValue({ openai: 'sk-test-key' });
    vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([
      ...claudeRows,
      { id: 'copilot-cli:gpt-6', name: 'GPT 6', provider: 'copilot-cli' },
      { id: 'openai:gpt-9', name: 'GPT 9', provider: 'openai' },
    ]);

    const first = await handlers.get('ai:getModels')!({ sender: {} });

    expect(Object.keys(first.grouped)).toEqual(expect.arrayContaining(['claude-code', 'copilot-cli', 'openai']));
    expect(getDefaultModel).toHaveBeenCalledTimes(1);

    defaultModel = 'claude-code:retired';
    const second = await handlers.get('ai:getModels')!({ sender: {} });

    expect(getDefaultModel).toHaveBeenCalledTimes(2);
    expect(second.grouped['claude-code']).toContainEqual({
      id: 'claude-code:retired',
      name: 'Retired model',
      provider: 'claude-code',
      unavailable: true,
    });
  });

  it('ai:getModelSourceStatuses returns the status of every source', async () => {
    const response = await handlers.get('ai:getModelSourceStatuses')!({});

    expect(response.success).toBe(true);
    expect(response.statuses).toHaveLength(2);
    expect(response.statuses).toContainEqual(
      expect.objectContaining({ provider: 'claude-code', state: 'saved-list', newModelIds: ['claude-code:opus-5'] })
    );
    expect(response.statuses).toContainEqual(
      expect.objectContaining({ provider: 'copilot-cli', state: 'saved-list', newModelIds: [] })
    );
  });

  it('ai:markModelPicked clears the New tag first, then announces the provider so open menus drop it', async () => {
    const newIdsAtAnnouncement: Array<{ provider: string; newModelIds: string[] }> = [];
    const stopListening = ModelRegistry.onCatalogChanged((provider) =>
      newIdsAtAnnouncement.push({ provider, newModelIds: getCatalogState(provider).status.newModelIds })
    );
    try {
      const response = await handlers.get('ai:markModelPicked')!({}, 'claude-code', 'claude-code:opus-5');

      expect(response).toEqual({ success: true });
      expect(newIdsAtAnnouncement).toEqual([{ provider: 'claude-code', newModelIds: [] }]);
    } finally {
      stopListening();
    }
  });

  // A click checks the provider whatever "Check for new models automatically" says
  // (this setup turns it off), and the answer carries the fresh statuses.
  it('ai:clearModelCache checks the named provider only and returns the statuses', async () => {
    const clearCache = vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    const refreshRegistryProvider = vi.fn(async () => {});
    checksDeps = { enabledProviders: () => ['claude-code', 'opencode'], isAutoCheckEnabled: () => false, refreshRegistryProvider };
    registerDetectionSource('claude-code', () => ({
      provider: 'claude-code',
      getCacheKey: () => 'claude 2.2.0 subscription',
      detect: async () => [{ rowId: 'claude-code:opus', model: 'opus', displayName: 'Opus' }],
    }));

    const response = await handlers.get('ai:clearModelCache')!({}, { provider: 'claude-code' });

    expect(response.success).toBe(true);
    expect(clearCache).toHaveBeenCalledExactlyOnceWith('claude-code');
    expect(refreshRegistryProvider).not.toHaveBeenCalled();
    expect(response.statuses).toContainEqual(expect.objectContaining({ provider: 'claude-code', origin: 'fresh', checking: false }));
  });

  // With no argument it covers the whole cache and every enabled provider. Settings passes one provider after a connection test.
  it('ai:clearModelCache with no argument clears the whole cache and checks every enabled provider', async () => {
    const clearCache = vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    const refreshRegistryProvider = vi.fn(async (_provider: string) => {});
    checksDeps = { enabledProviders: () => ['opencode', 'lmstudio'], isAutoCheckEnabled: () => false, refreshRegistryProvider };

    const response = await handlers.get('ai:clearModelCache')!({});

    expect(response).toMatchObject({ success: true, statuses: expect.any(Array) });
    expect(clearCache).toHaveBeenCalledTimes(1);
    expect(clearCache.mock.calls[0][0]).toBeUndefined();
    expect(refreshRegistryProvider.mock.calls.map(([provider]) => provider)).toEqual(['opencode', 'lmstudio']);
  });

  // The page open and a save keep the clear: an OpenAI-compatible endpoint that the user
  // changed would otherwise answer from its old cache.
  it.each([
    ['no argument', undefined],
    ['fresh: true', { fresh: true }],
  ])('ai:getAllModels clears every registry cache first with %s', async (_label, options) => {
    const clearCache = vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    const getAllModels = vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([]);

    const response = await handlers.get('ai:getAllModels')!({ sender: {} }, options);

    expect(response.success).toBe(true);
    expect(clearCache).toHaveBeenCalledTimes(1);
    expect(clearCache.mock.calls[0][0]).toBeUndefined();
    expect(getAllModels).toHaveBeenCalledTimes(1);
  });

  // A page that reads again after an announcement, or after a "Check for models" click, only
  // needs what the caches hold. A clear there would make every provider ask its tool again.
  it('ai:getAllModels with fresh: false clears nothing and reads through the registry', async () => {
    const clearCache = vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    const getAllModels = vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([]);

    const response = await handlers.get('ai:getAllModels')!({ sender: {} }, { fresh: false });

    expect(response.success).toBe(true);
    expect(clearCache).not.toHaveBeenCalled();
    expect(getAllModels).toHaveBeenCalledTimes(1);
  });

  // "Detect & Add AI Models" is a click too, so it checks while the automatic checks are off
  // (this setup turns them off). A provider that fails still serves its saved list, and only
  // its status tells the button about the failure.
  it('ai:getAllModels with discover: true checks the sources, clears nothing, and names a failed one', async () => {
    const clearCache = vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    const getAllModels = vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([]);
    const detect = vi.fn(async () => { throw new Error('offline'); });
    registerDetectionSource('claude-code', () => ({ provider: 'claude-code', getCacheKey: () => 'k', detect }));

    const response = await handlers.get('ai:getAllModels')!({ sender: {} }, { discover: true });

    expect(clearCache).not.toHaveBeenCalled();
    expect(detect).toHaveBeenCalledTimes(1);
    expect(getAllModels.mock.calls[0][3]).toMatchObject({ forceRefresh: true, discoverClaude: expect.any(Function) });
    expect(response.scanWarnings).toEqual(['Claude Agent']);
  });

  // The registry keeps one cache slot per provider, and a slot answers only a read with an
  // equal key and an equal LM Studio address. Settings must build its config as the pickers
  // do, or each of its reads replaces the slot of the pickers.
  it('ai:getAllModels reads the registry with the keys and the LM Studio address, the default one when the user set none', async () => {
    vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    const getAllModels = vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([]);
    vi.spyOn(getProviderCredentials(), 'availableKeys').mockReturnValue({ openai: 'sk-test-key' });

    await handlers.get('ai:getAllModels')!({ sender: {} });
    providerSettings = { lmstudio: { enabled: true, baseUrl: 'http://lm.test:1' } };
    await handlers.get('ai:getAllModels')!({ sender: {} });

    expect(getAllModels.mock.calls.map(([config]) => config)).toEqual([
      { openai: 'sk-test-key', lmstudio_url: LMSTUDIO_DEFAULT_BASE_URL },
      { openai: 'sk-test-key', lmstudio_url: 'http://lm.test:1' },
    ]);
  });
});

// "Test connection" tries the key as it is. It reads the raw list, so a key that the
// user has not saved cannot change the catalog or the registry cache, and the status
// that Settings shows stays as it was.
describe('ai:testConnection for OpenAI', () => {
  const now = Date.now();
  const saveList = vi.fn();
  const savedList: SavedModelList = {
    version: 1,
    provider: 'openai',
    cacheKey: 'api|https://api.openai.com/v1',
    refreshedAt: now,
    models: [{ rowId: 'openai:gpt-9', model: 'gpt-9', displayName: 'GPT 9' }],
  };
  const getApiKeyForProvider = vi.fn((_provider: string) => 'sk-typed-key');
  const testConnection = () => handlers.get('ai:testConnection')!({}, 'openai');

  beforeEach(() => {
    getApiKeyForProvider.mockClear();
    readCatalog.mockReset();
    listKeyModels.mockReset();
    saveList.mockClear();
    configureDetectedModelCatalog({
      persistence: { loadAll: () => ({ lists: [savedList], firstSeen: [] }), saveList, saveFirstSeen: vi.fn() },
      getRetainedModelIds: () => [],
      isAutoCheckEnabled: () => true,
      onNewModels: vi.fn(),
      onListChanged: vi.fn(),
      onStatusChanged: vi.fn(),
    });
    registerSettingsHandlers({ getApiKeyForProvider } as unknown as AIServiceContext);
  });

  afterEach(() => {
    resetDetectedModelCatalogForTests();
  });

  it('succeeds when the key lists a chat model, and leaves the registry and the catalog as they are', async () => {
    listKeyModels.mockResolvedValue([{ rowId: 'openai:gpt-5', model: 'gpt-5', displayName: 'GPT-5' }]);
    const before = getCatalogState('openai', now);

    await expect(testConnection()).resolves.toEqual({ success: true, provider: 'openai' });

    expect(listKeyModels).toHaveBeenCalledExactlyOnceWith('sk-typed-key');
    expect(readCatalog).not.toHaveBeenCalled();
    expect(getCatalogState('openai', now)).toEqual(before);
    expect(saveList).not.toHaveBeenCalled();
  });

  it('fails with the reason when the API rejects the key, and leaves the registry and the catalog as they are', async () => {
    listKeyModels.mockRejectedValue(new ModelDetectionError('needs-sign-in', 'The API key was rejected'));
    const before = getCatalogState('openai', now);

    await expect(testConnection()).resolves.toEqual({ success: false, error: 'The API key was rejected' });

    expect(readCatalog).not.toHaveBeenCalled();
    expect(getCatalogState('openai', now)).toEqual(before);
    expect(saveList).not.toHaveBeenCalled();
  });

  it('fails when the key lists no chat model', async () => {
    listKeyModels.mockResolvedValue([]);

    await expect(testConnection()).resolves.toEqual({
      success: false,
      error: 'The API listed no chat models for this key',
    });
  });
});

// "Test connection" for OpenAI-compatible endpoints passes when one endpoint lists a model. It
// reads what the endpoints answer now. A list that the catalog saved at an earlier check must
// not make it pass when every endpoint is down. These tests use the real provider and replace
// only the HTTP call.
describe('ai:testConnection for OpenAI-compatible endpoints', () => {
  const endpoint = { id: 'ep_one', name: 'Router', baseUrl: 'https://router.example/api/v1' };
  const savedList: SavedModelList = {
    version: 1,
    provider: 'openai-compatible',
    cacheKey: 'https://router.example/api/v1',
    refreshedAt: Date.now(),
    models: [{ rowId: 'openai-compatible:ep_one/gpt-saved', model: 'gpt-saved', displayName: 'Router / gpt-saved' }],
  };
  const fetchMock = vi.fn();
  const testConnection = () => handlers.get('ai:testConnection')!({}, 'openai-compatible');

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    OpenAICompatibleProvider.configureEndpoints({ list: async () => [endpoint], resolve: async () => endpoint });
    configureDetectedModelCatalog({
      persistence: { loadAll: () => ({ lists: [savedList], firstSeen: [] }), saveList: vi.fn(), saveFirstSeen: vi.fn() },
      getRetainedModelIds: () => [],
      isAutoCheckEnabled: () => true,
      onNewModels: vi.fn(),
      onListChanged: vi.fn(),
      onStatusChanged: vi.fn(),
    });
    registerSettingsHandlers({ getApiKeyForProvider: vi.fn() } as unknown as AIServiceContext);
  });

  afterEach(() => {
    OpenAICompatibleProvider.configureEndpoints(null);
    resetDetectedModelCatalogForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fails when every endpoint is down, although the catalog holds a saved list', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(testConnection()).resolves.toEqual({
      success: false,
      error: 'No endpoint returned a model. Test each endpoint in its settings.',
    });
  });

  it('succeeds when an endpoint lists a model', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'gpt-live' }] }), { status: 200 }));

    await expect(testConnection()).resolves.toEqual({ success: true, provider: 'openai-compatible' });
  });
});

// A model id with no provider prefix makes the handler look for the provider that lists it.
// A request never waits for a model check, so the lookup reads only what the app knows now.
// It reads every chat provider, the ones that are off too. These tests use the real registry. The vendor never
// answers: a lookup that asked it would never come back.
describe('extension chat provider lookup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    ModelRegistry.clearCache();
  });

  function setup(enabled: (provider: string) => boolean) {
    ModelRegistry.clearCache();
    const vendor = vi.spyOn(ModelRegistry as any, 'fetchFreshModels').mockImplementation(() => new Promise(() => undefined));
    const known = vi.spyOn(ModelRegistry, 'getKnownModels');
    vi.spyOn(getProviderCredentials(), 'availableKeys').mockReturnValue({ anthropic: 'sk-ant-key' });
    registerExtensionChatHandlers({
      getApiKeyForProvider: () => undefined,
      getNormalizedProviderSettings: () => ({ claude: { enabled: true }, openai: { enabled: true } }),
      isProviderEnabledForWorkspace: enabled,
    } as unknown as AIServiceContext);
    const request = () => handlers.get('extensions:ai-chat-completion')!({}, {
      messages: [{ role: 'user', content: 'Hello' }],
      model: 'some-model',
    });
    return { vendor, known, request };
  }

  it('reads every chat provider, the ones that are off too, and asks the vendor nothing', async () => {
    const { vendor, known, request } = setup((provider) => provider === 'openai');

    // The model is in no list, so the handler falls back to the first provider that is on.
    await expect(request()).rejects.toThrow('API key not configured for provider openai');

    expect(known.mock.calls).toEqual([['claude'], ['openai'], ['lmstudio']]);
    expect(vendor).not.toHaveBeenCalled();
  });

  it('finds a bare model id that only a provider that is off lists', async () => {
    const { vendor, known, request } = setup(() => false);
    known.mockImplementation(async (provider) =>
      provider === 'claude' ? [{ id: 'some-model', name: 'Some model', provider: 'claude' }] : []);

    // The lookup picks Claude, so the request fails on the Claude key, not on "No chat provider".
    await expect(request()).rejects.toThrow('API key not configured for provider claude');

    expect(known.mock.calls).toEqual([['claude']]);
    expect(vendor).not.toHaveBeenCalled();
  });
});

describe('extension widget queued messages', () => {
  const extensionId = 'com.test.colors';
  const workspacePath = '/widget-project';
  const target = 'widget-session';
  const other = 'other-session';
  const provider = 'claude-code';
  const callId = 'toolu_colors';
  const provenance = { actor: 'extension', origin: 'extension-widget', extensionId, toolCallId: callId };

  async function writePanelManifest(id: string, options: { defaultEnabled?: boolean; panelId?: string } = {}) {
    const extensionPath = join(app.getPath('userData'), 'extensions', id);
    await mkdir(extensionPath, { recursive: true });
    await writeFile(join(extensionPath, 'manifest.json'), JSON.stringify({
      id,
      name: 'Colors fixture',
      version: '1.0.0',
      main: 'index.js',
      defaultEnabled: options.defaultEnabled,
      contributions: {
        agentPanels: [{ id: options.panelId ?? 'palette', title: 'Palette', icon: 'palette', component: 'Palette' }],
      },
    }));
  }

  beforeAll(async () => {
    await writePanelManifest(extensionId);
  });

  it('reuses a successful manifest lookup for repeated panel messages', async () => {
    const fixture = await setup(true);
    const readdir = vi.mocked(extensionFs.readdir);
    readdir.mockClear();
    try {
      const scope = { extensionId, panelId: 'palette', workspacePath };
      await fixture.enqueuePanel(target, scope, 'First panel message');
      expect(readdir).toHaveBeenCalled();
      readdir.mockClear();
      await fixture.enqueuePanel(target, scope, 'Second panel message');
      expect(readdir).not.toHaveBeenCalled();
      expect(await fixture.list(target)).toHaveLength(2);
    } finally {
      readdir.mockClear();
      fixture.dispose();
    }
  });

  it('discovers a later manifest, honors its opt-in default, and refreshes it on enable or disable', async () => {
    const fixture = await setup(true);
    const extensionId = 'com.test.late-discovery';
    const scope = { extensionId, panelId: 'palette', workspacePath };
    try {
      await expect(fixture.enqueuePanel(target, scope, 'Missing')).rejects.toThrow('This extension panel is unavailable.');
      await writePanelManifest(extensionId, { defaultEnabled: false });
      await expect(fixture.enqueuePanel(target, scope, 'Opted out')).rejects.toThrow('This extension is disabled.');

      await writePanelManifest(extensionId, { defaultEnabled: false, panelId: 'renamed' });
      setExtensionEnabled(extensionId, true);
      await expect(fixture.enqueuePanel(target, scope, 'Stale declaration')).rejects.toThrow('This extension panel is unavailable.');
      const renamed = { ...scope, panelId: 'renamed' };
      await expect(fixture.enqueuePanel(target, renamed, 'Enabled')).resolves.toHaveProperty('queuedPromptId');
      setExtensionEnabled(extensionId, false);
      await expect(fixture.enqueuePanel(target, renamed, 'Disabled again')).rejects.toThrow('This extension is disabled.');
      setExtensionEnabled(extensionId, true);
      await expect(fixture.enqueuePanel(target, renamed, 'Re-enabled')).resolves.toHaveProperty('queuedPromptId');
    } finally {
      fixture.dispose();
    }
  });

  it('queues and delivers a panel message with its own session and extension attribution', async () => {
    const fixture = await setup(true);
    try {
      const panelId = 'palette';
      const text = 'Selected blue from the panel';
      const receipt = await fixture.enqueuePanel(target, { extensionId, panelId, workspacePath }, text);
      const promptProvenance = {
        actor: 'extension', origin: 'extension-panel', extensionId, panelId, queuedPromptId: receipt.queuedPromptId,
      };
      expect(await fixture.list(target)).toEqual([expect.objectContaining({
        id: receipt.queuedPromptId, prompt: text, panelSender: { extensionId },
      })]);
      expect(await fixture.list(other)).toEqual([]);
      await fixture.firstDrive();
      fixture.kick();
      await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), '[Nimbalyst: Message from extension "com.test.colors" panel "palette".]\nSelected blue from the panel',
        expect.objectContaining({ promptProvenance }), target, workspacePath,
      ));
    } finally {
      fixture.dispose();
    }
  });

  it('rejects panel queue requests from another project or a disabled extension', async () => {
    const fixture = await setup(true);
    const scope = { extensionId, panelId: 'palette', workspacePath };
    try {
      await expect(fixture.enqueuePanel(target, { ...scope, workspacePath: '/elsewhere' }, 'Wrong project'))
        .rejects.toThrow('The panel project does not match this session.');
      setExtensionEnabled(extensionId, false);
      await expect(fixture.enqueuePanel(target, scope, 'Disabled')).rejects.toThrow('This extension is disabled.');
      expect(fixture.create).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });

  it.each([
    { extensionId: 'com.test.unknown', panelId: 'palette' },
    { extensionId, panelId: 'undeclared' },
  ])('rejects a panel identity not declared by an installed extension ($extensionId:$panelId)', async identity => {
    const fixture = await setup(true);
    try {
      await expect(fixture.enqueuePanel(target, { ...identity, workspacePath }, 'Selected blue'))
        .rejects.toThrow('This extension panel is unavailable.');
      expect(fixture.create).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });

  it('admits a declared panel in an open project for a session in its worktree', async () => {
    const fixture = await setup(true);
    const worktreePath = join(workspacePath, 'worktree');
    vi.mocked(AISessionsRepository.get).mockResolvedValue({
      provider, workspacePath: worktreePath, worktreeProjectPath: workspacePath,
    } as never);
    try {
      const receipt = await fixture.enqueuePanel(target, { extensionId, panelId: 'palette', workspacePath }, 'Worktree prompt');
      expect(await fixture.list(target)).toEqual([
        expect.objectContaining({ id: receipt.queuedPromptId, prompt: 'Worktree prompt', panelSender: { extensionId } }),
      ]);
      expect(fixture.driveQueuedPrompts).toHaveBeenCalledWith(target, worktreePath, 'renderer-trigger');
    } finally {
      fixture.dispose();
    }
  });

  it.each(['idle', 'busy'])('delivers a message from a historical card to its own session (%s)', async state => {
    const fixture = await setup(state === 'busy');
    try {
      const { enqueue, list, send, scope, kick, onIdle, firstDrive } = fixture;
      const receipt = await enqueue(target, scope, 'Selected blue');
      expect(receipt.queuedPromptId).toMatch(/^local-/);
      expect(fixture.create).toHaveBeenCalledWith(expect.objectContaining({
        id: receipt.queuedPromptId, sessionId: target, prompt: 'Selected blue',
        documentContext: { promptProvenance: { ...provenance, queuedPromptId: receipt.queuedPromptId } },
      }));
      expect(await list(other)).toEqual([]);
      await firstDrive();
      if (state === 'busy') {
        expect(send).not.toHaveBeenCalled();
        expect(await list(target)).toEqual([expect.objectContaining({ id: receipt.queuedPromptId, prompt: 'Selected blue' })]);
        expect(onIdle).toHaveBeenCalledWith(target, expect.any(Function));
        kick();
      }
      await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), '[Nimbalyst: Message from extension widget "com.test.colors".]\nSelected blue',
        expect.objectContaining({ promptProvenance: { ...provenance, queuedPromptId: receipt.queuedPromptId } }),
        target, workspacePath,
      ));
    } finally {
      fixture.dispose();
    }
  });

  it('refuses a different session even when the same extension tool and provider id appear there', async () => {
    const fixture = await setup(false);
    try {
      await expect(fixture.enqueue(other, fixture.scope, 'Selected blue')).rejects.toThrow('does not belong to this session');
      expect(fixture.create).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });

  it('enqueues from the original historical card after actual cache eviction and a session reparse', async () => {
    const fixture = await setup(true);
    try {
      for (let index = 0; index < 16; index++) {
        await fixture.runtime.getViewMessages(`other-tab-${index}`, provider);
      }
      expect(await fixture.runtime.needsTransformation(target)).toBe(true);
      const recovered = await fixture.enqueue(target, fixture.scope, 'After eviction');
      const rebuilt = await fixture.runtime.getViewMessages(target, provider);
      expect(rebuilt[0].id).not.toBe(fixture.renderedTool.id);
      await fixture.runtime.forceReparseSession(target, provider);
      expect(await fixture.runtime.needsTransformation(target)).toBe(true);

      const receipt = await fixture.enqueue(target, fixture.scope, 'Still the same card');
      const reparsed = await fixture.runtime.getViewMessages(target, provider);
      expect(reparsed[0].id).not.toBe(rebuilt[0].id);
      expect(await fixture.list(target)).toEqual([
        expect.objectContaining({ id: recovered.queuedPromptId }), expect.objectContaining({ id: receipt.queuedPromptId }),
      ]);
      expect(fixture.create).toHaveBeenCalledTimes(2);
      expect(fixture.create).toHaveBeenLastCalledWith(expect.objectContaining({
        sessionId: target, documentContext: { promptProvenance: { ...provenance, queuedPromptId: receipt.queuedPromptId } },
      }));
    } finally {
      fixture.dispose();
    }
  });

  it.each([true, false])('uses the composer terminal path when the CLI terminal is active: %s', async active => {
    const fixture = await setup(true, false, 'claude-code-cli');
    const readLiveState = vi.fn(async () => 'idle');
    const snapshot = vi.spyOn(getSessionStateManager(), 'getSessionState').mockReturnValue({ status: 'running' } as never);
    vi.mocked(getTerminalSessionManager).mockReturnValue({
      isTerminalActive: () => active, getClaudeCliLiveTurnState: readLiveState,
    } as never);
    const writes = vi.fn();
    const flush = vi.spyOn(cliQueue, 'flushNextClaudeCliQueuedPromptForSession').mockImplementation(
      (sessionId, workspacePath) => flushNextClaudeCliQueuedPrompt({ sessionId, workspacePath }, {
        ...fixture.queue,
        isIdleNow: () => true,
        submit: input => submitClaudeCliPrompt(input, {
          writeToTerminal: writes, logUserPrompt: async () => {}, sendAnalytics: vi.fn(), delay: async () => {},
        }),
      }),
    );
    try {
      await fixture.enqueue(target, fixture.scope, 'Selected blue');
      if (active) {
        await vi.waitFor(() => expect(writes).toHaveBeenCalledWith(target,
          expect.stringContaining('[Nimbalyst: Message from extension widget "com.test.colors".] Selected blue')));
        expect(readLiveState).toHaveBeenCalledExactlyOnceWith(target);
        expect(flush).toHaveBeenCalledExactlyOnceWith(target, workspacePath);
      } else {
        expect(await fixture.list(target)).toHaveLength(1);
        expect(readLiveState).not.toHaveBeenCalled();
        expect(flush).not.toHaveBeenCalled();
      }
      expect(fixture.driveQueuedPrompts).not.toHaveBeenCalled();
    } finally {
      flush.mockRestore();
      snapshot.mockRestore();
      vi.mocked(getTerminalSessionManager).mockReset();
      fixture.dispose();
    }
  });

  it('keeps widget then composer FIFO order while the current turn drains', async () => {
    const fixture = await setup(true, true);
    try {
      await fixture.enqueue(target, fixture.scope, 'Selected blue');
      await fixture.enqueueTyped('Typed text');
      await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(2));
      expect(fixture.send.mock.calls.map(call => call[1])).toEqual([
        '[Nimbalyst: Message from extension widget "com.test.colors".]\nSelected blue',
        'Typed text',
      ]);
    } finally {
      fixture.dispose();
    }
  });

  it('lists only widget attribution and leaves composer document context in main', async () => {
    const fixture = await setup(true);
    try {
      await fixture.enqueueTyped('Typed text', { filePath: '/fixture.md', content: 'Private document body' });
      await fixture.enqueue(target, fixture.scope, 'Selected blue');
      expect(await fixture.list(target)).toEqual([
        { id: expect.any(String), timestamp: expect.any(Number), attachments: undefined, prompt: 'Typed text' },
        {
          id: expect.any(String), timestamp: expect.any(Number), attachments: undefined, prompt: 'Selected blue',
          widgetSender: { extensionId },
        },
      ]);
      expect((await fixture.queue.listPending(target))[0].documentContext?.content).toBe('Private document body');
    } finally {
      fixture.dispose();
    }
  });

  it('queues a frame message under its app identity and dispatches it separately from typed text', async () => {
    const fixture = await setup(true);
    const serverName = 'fixture.app';
    const record = { sessionId: target, workspacePath, callId, serverName } as never;
    const authorize = vi.spyOn(mcpAppShell, 'runMcpAppFrameAction').mockImplementation(async (_event, _call, _handle, run) =>
      run(record, () => {}, new AbortController().signal));
    try {
      await fixture.enqueueAppMessage({ role: 'user', content: [{ type: 'text', text: 'App message' }] });
      await fixture.enqueueTyped('Typed text');
      expect(await fixture.list(target)).toEqual([
        expect.objectContaining({ prompt: 'App message', mcpAppSender: { serverName } }),
        expect.objectContaining({ prompt: 'Typed text' }),
      ]);
      expect((await fixture.queue.listPending(target))[0].documentContext?.promptProvenance).toMatchObject({
        actor: 'mcp-app', origin: 'mcp-app', serverName, toolCallId: callId,
      });
      expect(await fixture.list(other)).toEqual([]);
      await fixture.firstDrive();
      fixture.kick();
      await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(2));
      expect(fixture.send.mock.calls.map(call => call[1])).toEqual([
        '[Nimbalyst: Message from MCP App "fixture.app".]\nApp message', 'Typed text',
      ]);
    } finally {
      authorize.mockRestore();
      fixture.dispose();
    }
  });

  it('limits consecutive app messages across frames and resets on a typed prompt', async () => {
    const fixture = await setup(true);
    const authorize = vi.spyOn(mcpAppShell, 'runMcpAppFrameAction').mockImplementation(async (_event, call, _handle, run) =>
      run({ sessionId: target, workspacePath, callId: call.callId, serverName: call.callId } as never, () => {}, new AbortController().signal));
    const message = { role: 'user', content: [{ type: 'text', text: 'App message' }] };
    try {
      fixture.publishQueueStateToSync.mockRejectedValueOnce(new Error('Queue sync unavailable'));
      await expect(fixture.enqueueAppMessage(message, 'frame-0')).rejects.toThrow('Queue sync unavailable');
      // The row was admitted before the failed sync, so it still uses a slot.
      for (let index = 1; index < 5; index++) await fixture.enqueueAppMessage(message, `frame-${index % 2}`);
      await fixture.enqueue(target, fixture.scope, 'Widget message');
      expect(await fixture.enqueueAppMessage(message, 'another-frame')).toMatchObject({ isError: true });
      expect(fixture.create).toHaveBeenCalledTimes(6);
      await fixture.enqueueTyped('Typed text');
      expect(await fixture.enqueueAppMessage(message)).toEqual({});
      expect(fixture.create).toHaveBeenCalledTimes(8);
    } finally {
      await fixture.enqueueTyped('Reset fixture');
      authorize.mockRestore();
      fixture.dispose();
    }
  });

  it('refuses a retained widget host after the extension is disabled', async () => {
    const fixture = await setup(false);
    try {
      setExtensionEnabled(extensionId, false);
      await expect(fixture.enqueue(target, fixture.scope, 'Selected blue')).rejects.toThrow('disabled');
      expect(fixture.create).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });

  async function setup(startBusy: boolean, backgroundDrain = false, sessionProvider = provider) {
    // Both sessions have a completed tool call with the same provider id.
    // Raw row ids are globally allocated by the production message log.
    const runtime = new TranscriptRuntime({
      async getMessages(sessionId, afterId = 0) {
        const baseId = sessionId === target ? 100 : 200;
        return [
          { id: baseId + 1, direction: 'output' as const, content: JSON.stringify({
            type: 'assistant', message: { id: 'reply', content: [{
              type: 'tool_use', id: callId, name: 'mcp__nimbalyst-colors__colors_pick', input: {},
            }] },
          }) },
          { id: baseId + 2, direction: 'output' as const, content: JSON.stringify({
            type: 'user', message: { role: 'user', content: [{
              type: 'tool_result', tool_use_id: callId, content: 'Ready',
            }] },
          }) },
        ].filter(row => row.id > afterId).map(row => ({ ...row, sessionId, source: provider, createdAt: new Date(row.id) }));
      },
    });
    const tool = (await runtime.getViewMessages(target, provider)).find(message => message.type === 'tool_call');
    await runtime.getViewMessages(other, provider);
    expect(tool?.toolCall?.status).toBe('completed');
    TranscriptMigrationRepository.setService(runtime);
    windows.set(1, senderWindow as unknown as Electron.BrowserWindow);
    windowStates.set(1, { workspacePath } as never);
    registerExtensionTools(workspacePath, [{
      name: 'colors.pick', extensionId, description: 'Pick a color', inputSchema: { type: 'object', properties: {} },
      scope: 'global', hasTranscriptWidget: true,
    }], new Map());
    setExtensionEnabled(extensionId, true);
    const sessions = vi.spyOn(AISessionsRepository, 'get').mockResolvedValue({ provider: sessionProvider, workspacePath } as never);
    const analytics = vi.spyOn(AnalyticsService, 'getInstance').mockReturnValue({ sendEvent: vi.fn() } as never);
    const rows = new Map<string, ClaimedQueuedPrompt & { sessionId: string }>();
    const create = vi.fn(async (input: ClaimedQueuedPrompt & { sessionId: string }) => {
      const row = { ...input, createdAt: Date.now() };
      rows.set(row.id, row);
      return row;
    });
    const queue = {
      create,
      listPending: async (id: string) => [...rows.values()].filter(row => row.sessionId === id),
      claim: async (id: string) => {
        const row = rows.get(id);
        rows.delete(id);
        return row ?? null;
      },
      complete: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
    };
    const store = vi.spyOn(stores, 'getQueuedPromptsStore').mockReturnValue(queue as never);
    const send = vi.fn<NonNullable<Parameters<typeof tryClaimAndDispatchNextQueuedPrompt>[0]['sendMessageHandler']>>(
      async () => ({ content: 'ok' }),
    );
    const guard = new SessionProcessingGuard();
    let busy = startBusy;
    const canDispatchIntoDrain = () => busy && backgroundDrain;
    let idle: (() => void) | undefined;
    const onIdle = vi.fn((_id: string, listener: () => void) => {
      idle = listener;
      return () => { idle = undefined; };
    });
    const driver = new QueueDriveService({
      attempt: input => runQueueDriveAttempt({
        listPendingIds: async id => (await queue.listPending(id)).map(row => row.id),
        isChainActive: id => guard.has(id),
        isSessionBusy: () => busy,
        canDispatchIntoDrain,
        resolveWindow: async () => ({ kind: 'window', opened: false, window: senderWindow as unknown as Electron.BrowserWindow }),
        failAllPending: async () => 0,
        dispatch: ({ sessionId, workspacePath, window, reason }) => tryClaimAndDispatchNextQueuedPrompt({
          sessionId, workspacePath, targetWindow: window, source: reason,
          queueStore: queue, processingSet: guard, sendMessageHandler: send,
          canBypassChainGuard: canDispatchIntoDrain,
          startSession: async () => {}, onPromptClaimed: () => {},
          continueQueuedPromptChain: async (id, path) => { void driver.drive(id, path, 'fifo-continuation'); },
          logError: vi.fn(), logInfo: vi.fn(),
        }),
        logWarn: vi.fn(),
      }, input),
      onWindowAvailable: () => () => {},
      onSessionIdle: onIdle,
      logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn(),
    });
    let drive: Promise<unknown> | undefined;
    const driveQueuedPrompts = vi.fn<AIServiceContext['driveQueuedPrompts']>((id, path, reason) => {
      const attempt = driver.drive(id, path, reason);
      drive = attempt;
      return attempt;
    });
    const publishQueueStateToSync = vi.fn(async () => {});
    const queueContext: Pick<AIServiceContext, 'publishQueueStateToSync' | 'driveQueuedPrompts'> = {
      publishQueueStateToSync, driveQueuedPrompts,
    };
    registerQueuedPromptHandlers(queueContext as AIServiceContext);
    const sender = { sender: { isDestroyed: () => false, send: vi.fn() } };
    return {
      create, send, onIdle, queue, driveQueuedPrompts, publishQueueStateToSync, runtime, renderedTool: tool!,
      scope: { workspacePath, extensionId, rawReference: tool!.toolCall?.rawReference },
      enqueue: (sessionId: string, scope: unknown, prompt: string) =>
        handlers.get('ai:queueExtensionWidgetMessage')!(sender, sessionId, scope, prompt),
      enqueuePanel: (sessionId: string, scope: unknown, prompt: string) =>
        handlers.get('ai:queueExtensionPanelMessage')!(sender, sessionId, scope, prompt),
      enqueueTyped: (prompt: string, documentContext?: object) =>
        handlers.get('ai:createQueuedPrompt')!(sender, target, prompt, undefined, documentContext),
      enqueueAppMessage: (message: unknown, appCallId = callId) => handlers.get('mcp-app:message')!(sender,
        { workspacePath, sessionId: target, callId: appCallId }, `handle-${appCallId}`, message),
      list: (id: string) => handlers.get('ai:listPendingPrompts')!(sender, id),
      firstDrive: async () => { await drive; },
      kick: () => { busy = false; idle?.(); },
      dispose() {
        driver.dispose();
        store.mockRestore();
        sessions.mockRestore();
        analytics.mockRestore();
        setExtensionEnabled(extensionId, true);
        unregisterExtensionTools(workspacePath);
        TranscriptMigrationRepository.clearService();
        windows.delete(1);
        windowStates.delete(1);
      },
    };
  }
});

it('cancelling an idle app permission preserves earlier apps and both Stop counters', async () => {
  const sessionId = 'idle-app-cancel';
  const provider = new ClaudeCodeProvider();
  const abort = vi.spyOn(provider, 'abort');
  const log = vi.spyOn(provider as any, 'logAgentMessage').mockResolvedValue(undefined);
  const scope = { sessionId, workspacePath: '/app-fixture', callId: 'old-app', toolName: 'mcp__fixture__show' };
  const record = { ...scope, serverName: 'fixture', serverIdentity: 'fixture', serverTransport: 'stdio' as const,
    resourceUri: 'ui://fixture/view', html: 'Fixture', input: {}, result: { content: [] } };
  mcpAppRecords.publish(mcpAppRecords.begin(scope, Symbol())!, record);
  const pending = Promise.withResolvers<unknown>();
  void pending.promise.catch(() => {});
  const requestId = 'app-control-tool-idle-app-cancel-fixture';
  (provider as any).permissions.pendingToolPermissions.set(requestId, pending);
  getProvider.mockReturnValueOnce(provider);
  const stopGeneration = sessionStopGeneration(sessionId);
  registerInteractivePromptHandlers(stubContext);
  try {
    const cancel = handlers.get('claude-code:cancel-tool-permission')!;
    expect(await cancel({}, { requestId, sessionId })).toEqual({ success: true });
    await expect(pending.promise).rejects.toThrow('User cancelled');
    expect(abort).not.toHaveBeenCalled();
    expect(provider.getStopCount()).toBe(0);
    expect(log).toHaveBeenCalledWith(sessionId, 'claude-code', 'output', expect.stringContaining(requestId));
    expect(sessionStopGeneration(sessionId)).toBe(stopGeneration);
    expect(mcpAppRecords.get(sessionId, scope.callId)).toBe(record);
  } finally {
    mcpAppRecords.revokeSession(sessionId);
  }
});

it('cancels a checked app approval on the normal pipe without aborting the turn', async () => {
  const sessionId = 'normal-pipe-app-cancel';
  const provider = new ClaudeCodeProvider();
  const internals = provider as any;
  vi.spyOn(internals, 'logAgentMessage').mockResolvedValue(undefined);
  vi.spyOn(internals, 'resolveImmediateToolDecision').mockResolvedValue(null);
  vi.spyOn(internals, 'pollForPermissionResponse').mockResolvedValue(undefined);
  const controller = new AbortController();
  internals.abortController = controller;
  const abort = vi.spyOn(provider, 'abort');
  const approval = new McpAppApproval();
  const tool = 'mcp__fixture__show';
  const finishWait = vi.fn();
  approval.active = { tool, wait: () => finishWait };
  const pending = Promise.withResolvers<{ requestId: string }>();
  provider.once('toolPermission:pending', pending.resolve);
  getProvider.mockReturnValueOnce(provider);
  registerInteractivePromptHandlers(stubContext);
  const generation = sessionStopGeneration(sessionId);
  const canUseTool = internals.createCanUseToolHandler(sessionId, '/fixture', undefined, undefined, undefined, false, approval);
  const result = canUseTool(tool, {}, { signal: controller.signal, toolUseID: 'toolu_mcp_call_test' });
  const { requestId } = await pending.promise;
  const cancel = handlers.get('claude-code:cancel-tool-permission')!;
  await expect(cancel({}, { requestId, sessionId })).resolves.toEqual({ success: true });
  await expect(result).resolves.toMatchObject({ behavior: 'deny' });
  expect(finishWait).toHaveBeenCalledOnce();
  expect(abort).not.toHaveBeenCalled();
  expect(controller.signal.aborted).toBe(false);
  expect(provider.getStopCount()).toBe(0);
  expect(sessionStopGeneration(sessionId)).toBe(generation);
});

// #1978: steering hands a message to the running turn. `delivered: false`
// means nothing was sent and the renderer queues the message instead.
describe('Command Center session controls', () => {
  it('restores an ordered workflow across host restarts and consumes each accepted task once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workflow-'));
    const file = join(root, RUN_SHEET_DIR, 'build.md');
    const write = (done: number) =>
      writeFile(
        file,
        [
          '---',
          'runSheet: {}',
          '---',
          '# Release',
          '```steps',
          'stages: [started, done]',
          'items:',
          ...['build', 'review', 'test'].map(
            (id, i) =>
              '  - {id: ' +
              id +
              ', title: ' +
              id +
              ', owner: ' +
              id +
              ', stage: ' +
              (i < done ? 'done' : 'started') +
              (i ? ', dependsOn: ' + ['build', 'review'][i - 1] : '') +
              '}',
          ),
          '```',
        ].join('\n'),
      );
    const person = (id: string) => ({ id, title: id, provider: 'claude-code', worktreeId: null });
    const step = (id: string, target: string, automatic = true) => {
      const details = {
        source: person(id),
        target: person(target),
        workspacePath: '/ws',
        task: { coordinatorSessionId: 'build', stepId: id },
        mode: 'review' as const,
        includeEvidence: false,
        note: 'Private ' + id,
      };
      return {
        automatic,
        request: {
          ...details,
          preview: handoffPrompt(details, {
            summary: 'Release · Step ' + id + ' · ' + id + '\nAccepted',
            evidence: '',
          }),
        },
      };
    };
    const workflow = {
      ...step('build', 'review'),
      persistent: true,
      next: [step('review', 'test'), step('test', 'approve', false)],
    };
    vi.mocked(getRunSheetSession).mockImplementation(async (id, workspacePath) => ({
      ...person(id),
      workspacePath,
      worktreePath: root,
      createdBySessionId: null,
      originalSpawnerSessionId: null,
    }));
    const confirm = vi
      .mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false });
    let duringAdmission: Record<string, unknown> = {};
    const create = vi.fn(async (input: ClaimedQueuedPrompt, current: () => void) => {
      current();
      duringAdmission = structuredClone(workflowDisk);
      return { ...input, createdAt: 1 };
    });
    const store = vi.spyOn(stores, 'getQueuedPromptsStore').mockReturnValue({ create } as never);
    const analytics = vi.spyOn(AnalyticsService, 'getInstance').mockReturnValue({ sendEvent: vi.fn() } as never);
    windows.set(1, senderWindow as unknown as Electron.BrowserWindow);
    windowStates.set(1, { workspacePath: '/ws' } as never);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let close: () => void = () => {};
    function boot() {
      close();
      vi.clearAllTimers();
      registerQueuedPromptHandlers({
        driveQueuedPrompts: vi.fn(),
        publishQueueStateToSync: vi.fn(),
      } as unknown as AIServiceContext);
      const sender = {
        send: vi.fn(),
        isDestroyed: () => false,
        once: (_name: string, fn: () => void) => {
          close = fn;
        },
      };
      return (action: string, args = {}) =>
        handlers.get('ai:command-center-automation')!({ sender }, { action, ...args });
    }
    let call = boot();
    const tick = () => vi.advanceTimersByTimeAsync(5000);
    const restore = async () => {
      call = boot();
      expect(await call('restore', { workspacePath: '/closed' })).toMatchObject({ success: false });
      expect(await call('restore', { workspacePath: '/ws' })).toMatchObject({ success: true });
    };
    const status = async () => (await call('list')).items[0];
    try {
      await mkdir(join(root, RUN_SHEET_DIR), { recursive: true });
      await write(0);
      expect(await call('arm', { ...workflow, next: [step('test', 'approve')] })).toMatchObject({
        success: false,
      });
      confirm.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
      confirm.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      expect(await call('arm', workflow)).toMatchObject({ cancelled: true });
      expect(await status()).toBeUndefined();
      expect(Object.keys(workflowDisk)).toHaveLength(0);
      expect(await call('arm', workflow)).toMatchObject({ success: true });
      expect(JSON.stringify(workflowDisk)).not.toContain('Private build');
      expect(Object.keys(workflowDisk)).not.toHaveLength(0);
      await restore();
      expect(await status()).toMatchObject({ position: 1, total: 3, persistent: true });
      const graph = (await status()).steps;
      expect(graph).toEqual(
        ['build', 'review', 'test'].map((id, index) => ({
          task: 'Release · Step ' + id + ' · ' + id,
          stepId: id,
          coordinatorSessionId: 'build',
          source: id,
          sourceId: id,
          destination: ['review', 'test', 'approve'][index],
          destinationId: ['review', 'test', 'approve'][index],
          mode: 'review',
          automatic: index < 2,
        })),
      );
      expect(JSON.stringify(graph)).not.toContain('Private build');
      expect(await call('arm', workflow)).toMatchObject({ success: false });
      expect(await call('restore', { workspacePath: '/ws' })).toMatchObject({ success: true });
      expect((await call('list')).items).toHaveLength(1);
      await write(1);
      await tick();
      await vi.waitFor(async () => expect((await status()).position).toBe(2));
      expect(create).toHaveBeenCalledTimes(1);
      await restore();
      await tick();
      expect(create).toHaveBeenCalledTimes(1);
      await write(2);
      await tick();
      await vi.waitFor(async () => expect((await status()).position).toBe(3));
      await write(3);
      await tick();
      await vi.waitFor(async () => expect((await status()).state).toBe('ready'));
      expect(create).toHaveBeenCalledTimes(2);
      await restore();
      await tick();
      await vi.waitFor(async () => expect((await status()).state).toBe('ready'));
      const { id } = await status();
      expect(await call('approve', { id })).toMatchObject({ success: true });
      expect(create.mock.calls.map(([input]) => input.prompt)).toEqual(
        [workflow, ...workflow.next].map((x) => x.request.preview),
      );
      await restore();
      await tick();
      expect((await status()).state).toBe('queued');
      expect(create).toHaveBeenCalledTimes(3);
      await call('cancel', { id });
      await restore();
      expect(await status()).toBeUndefined();
      // A task that finished before its own handoff cannot advance the workflow.
      await write(0);
      expect(await call('arm', workflow)).toMatchObject({ success: true });
      await write(2);
      await tick();
      await vi.waitFor(async () => expect((await status()).state).toBe('stopped'));
      expect(create).toHaveBeenCalledTimes(3);
      await call('cancel', { id: (await status()).id });
      await write(0);
      expect(await call('arm', workflow)).toMatchObject({ success: true });
      beginSessionStop('review')();
      await restore();
      await write(1);
      await tick();
      await vi.waitFor(async () => expect((await status()).state).toBe('stopped'));
      expect(create).toHaveBeenCalledTimes(3);
      // Simulate losing the process after queue admission but before the receipt was saved.
      Object.assign(workflowDisk, duringAdmission);
      await restore();
      await write(3);
      await tick();
      expect(await status()).toMatchObject({ state: 'stopped', message: expect.stringMatching(/interrupted/) });
      expect(create).toHaveBeenCalledTimes(3);
      await call('cancel', { id: (await status()).id });

      // Two required paths join before release. Documentation continues separately.
      const tasks = ['build', 'review', 'test', 'docs', 'publish', 'release'];
      const writePaths = (...accepted: string[]) =>
        writeFile(
          file,
          [
            '---',
            'runSheet: {}',
            '---',
            '# Release',
            '```steps',
            'stages: [started, done]',
            'items:',
            ...tasks.map(
              (id) =>
                '  - {id: ' +
                id +
                ', title: ' +
                id +
                ', owner: ' +
                id +
                ', stage: ' +
                (accepted.includes(id) ? 'done' : 'started') +
                '}',
            ),
            '```',
          ].join('\n'),
        );
      const lane = (independent: boolean, ...tasks: string[]) => ({ independent, tasks });
      const layout = [
        [lane(false, 'build')],
        [lane(false, 'review'), lane(false, 'test'), lane(true, 'docs', 'publish')],
        [lane(false, 'release')],
      ];
      const split = {
        persistent: true,
        layout,
        titles: tasks,
        ...step('build', 'review', false),
        next: [
          step('build', 'test', false),
          step('build', 'docs'),
          step('docs', 'publish'),
          step('review', 'release'),
        ],
      };
      await writePaths();
      expect(
        await call('arm', {
          ...split,
          layout: [layout[0], [lane(true, 'review', 'test', 'docs', 'publish', 'release')]],
        }),
      ).toMatchObject({ success: false });
      expect(await call('arm', { ...split, titles: [...tasks.slice(0, 5), 'changed'] })).toMatchObject({
        success: false,
      });
      expect(await call('arm', split)).toMatchObject({ success: true });
      const workflowId = (await status()).id;
      await writePaths('build');
      await tick();
      await vi.waitFor(async () => expect((await status()).readyIds).toEqual(['review', 'test']));
      expect(create).toHaveBeenCalledTimes(4);
      expect(await call('approve', { id: workflowId })).toMatchObject({ success: false });
      const approve = (stepId: string) => call('approve', { id: workflowId, stepId });
      expect(await approve('test')).toMatchObject({ success: true });
      expect(await approve('test')).toMatchObject({ success: false });
      expect(await approve('review')).toMatchObject({ success: true });
      await writePaths('build', 'test');
      await tick();
      await vi.waitFor(async () => expect((await status()).acceptedIds).toContain('test'));
      expect(create).toHaveBeenCalledTimes(6);
      await restore();
      await writePaths('build', 'test', 'review');
      await tick();
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(7));
      expect(create.mock.calls.at(-1)?.[0].prompt).toBe(split.next[3].request.preview);
      await writePaths('build', 'test', 'review', 'release', 'docs');
      await tick();
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(8));
      expect(create.mock.calls.at(-1)?.[0].prompt).toBe(split.next[2].request.preview);
      await writePaths(...tasks);
      await tick();
      await vi.waitFor(async () => expect((await status()).state).toBe('queued'));
      await restore();
      expect((await status()).acceptedIds).toEqual(tasks);
      expect(JSON.stringify(await status())).not.toContain('Private');
      expect(create).toHaveBeenCalledTimes(8);
    } finally {
      close();
      vi.useRealTimers();
      windows.delete(1);
      windowStates.delete(1);
      store.mockRestore();
      analytics.mockRestore();
      confirm.mockReset();
      vi.mocked(getRunSheetSession).mockReset();
      for (const key of Object.keys(workflowDisk)) delete workflowDisk[key];
      await rm(root, { recursive: true, force: true });
    }
  });
  it('waits for acceptance and prerequisites, consumes approval once and respects cancellation and Stop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'handoff-watch-'));
    const plan = join(root, RUN_SHEET_DIR, 'lead.md');
    const sheet = (stage = 'built', dependency = 'built') =>
      [
        '---',
        'runSheet: {}',
        '---',
        '# Web',
        '```steps',
        'stages: [built, verified, shipped]',
        'acceptedAt: verified',
        'items:',
        '  - {id: a, title: Layout, owner: this, stage: ' + stage + ', dependsOn: b, evidence: Private}',
        '  - {id: b, title: Data, stage: verified, dependsOn: c}',
        '  - {id: c, title: Schema, stage: ' + dependency + '}',
        '```',
      ].join('\n');
    const source = { id: 'lead', title: 'Build', provider: 'claude-code', worktreeId: null };
    const target = { id: 'qa', title: 'Check', provider: 'openai-codex', worktreeId: null };
    const task = { stepId: 'a', coordinatorSessionId: 'lead' };
    const request = {
      source,
      target,
      task,
      workspacePath: '/ws',
      note: 'Check tabs.',
      includeEvidence: false,
      mode: 'review' as const,
      preview: handoffPrompt(
        { source, mode: 'review', note: 'Check tabs.', includeEvidence: false },
        { summary: 'Web · Step a · Layout\nAccepted', evidence: '' },
      ),
    };
    const confirm = vi
      .mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false });
    const create = vi.fn(async (input: ClaimedQueuedPrompt, current: () => void) => {
      current();
      return { ...input, createdAt: 1234 };
    });
    const store = vi.spyOn(stores, 'getQueuedPromptsStore').mockReturnValue({ create } as never);
    const analytics = vi.spyOn(AnalyticsService, 'getInstance').mockReturnValue({ sendEvent: vi.fn() } as never);
    vi.mocked(getRunSheetSession).mockImplementation(async (id, workspacePath) => ({
      ...(id === source.id ? source : target),
      id,
      workspacePath,
      worktreePath: id === 'lead' ? root : null,
      createdBySessionId: null,
      originalSpawnerSessionId: null,
    }));
    const driveQueuedPrompts = vi.fn();
    registerQueuedPromptHandlers({
      driveQueuedPrompts,
      publishQueueStateToSync: vi.fn(),
    } as unknown as AIServiceContext);
    const handler = handlers.get('ai:command-center-automation')!;
    const sender = { send: vi.fn(), isDestroyed: () => false, once: vi.fn(), removeListener: vi.fn() };
    const call = (action: string, args = {}) => handler({ sender }, { action, ...args });
    const arm = (automatic = false) => call('arm', { request, automatic });
    windows.set(1, senderWindow as unknown as Electron.BrowserWindow);
    windowStates.set(1, { workspacePath: '/ws' } as never);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await mkdir(join(root, RUN_SHEET_DIR), { recursive: true });
      await writeFile(plan, sheet());
      confirm.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      expect(await arm(true)).toMatchObject({ cancelled: true });
      expect(await arm(true)).toMatchObject({ success: true });
      expect(await arm(true)).toMatchObject({ success: false });
      await writeFile(plan, sheet('verified'));
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(async () =>
        expect((await call('list')).items[0].message).toBe('Waiting for prerequisites'),
      );
      expect(create).not.toHaveBeenCalled();
      setQueuePaused(target.id, true);
      await writeFile(plan, sheet('verified', 'verified').replace('Private', 'New details'));
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(async () => expect((await call('list')).items[0].state).toBe('queued'));
      await vi.advanceTimersByTimeAsync(10000);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].prompt).toBe(request.preview);
      expect(driveQueuedPrompts).not.toHaveBeenCalled();
      expect(await arm()).toMatchObject({ success: false });
      setQueuePaused(target.id, false);
      await writeFile(plan, sheet());
      expect(await arm()).toMatchObject({ success: true });
      await writeFile(plan, sheet('verified', 'verified'));
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(async () =>
        expect((await call('list')).items.some((item: any) => item.state === 'ready')).toBe(true),
      );
      const { id } = (await call('list')).items.find((item: any) => item.state === 'ready');
      confirm.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      expect(await call('approve', { id })).toMatchObject({ cancelled: true });
      expect(create).toHaveBeenCalledTimes(1);
      await Promise.all([call('approve', { id }), call('approve', { id })]);
      expect(create).toHaveBeenCalledTimes(2);
      await writeFile(plan, sheet());
      await arm(true);
      const waiting = async () => (await call('list')).items.find((item: any) => item.state === 'waiting');
      expect(await call('cancel', { id: (await waiting()).id })).toMatchObject({ success: true });
      await arm(true);
      beginSessionStop(target.id)();
      await writeFile(plan, sheet('verified', 'verified'));
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(async () => expect(await waiting()).toBeUndefined());
      expect(create).toHaveBeenCalledTimes(2);
      await writeFile(plan, sheet());
      expect(await arm(true)).toMatchObject({ success: true });
      expect((await handler({ sender: { ...sender } }, { action: 'list' })).items).toEqual([]);
      await writeFile(plan, sheet('verified', 'verified').replace('acceptedAt: verified', 'acceptedAt: built'));
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(async () => expect(await waiting()).toBeUndefined());
      expect(create).toHaveBeenCalledTimes(2);
      await writeFile(plan, sheet());
      expect(await arm(true)).toMatchObject({ success: true });
      sender.once.mock.calls.find(([name]) => name === 'destroyed')![1]();
      expect((await call('list')).items).toEqual([]);
      await writeFile(plan, sheet('verified', 'verified'));
      await vi.advanceTimersByTimeAsync(5000);
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      setQueuePaused(target.id, false);
      windows.delete(1);
      windowStates.delete(1);
      store.mockRestore();
      analytics.mockRestore();
      confirm.mockReset();
      vi.mocked(getRunSheetSession).mockReset();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('reads only the shared step in its own checkout and rejects changed evidence during confirmation',async()=>{
    const root=await mkdtemp(join(tmpdir(),'handoff-test-'));
    const plan=join(root,RUN_SHEET_DIR,'lead.md');
    const markdown=['---','runSheet: {}','---','# UI','```steps','stages: [built, reviewed]','items:',
      '  - {id: a, title: Layout, owner: this, collaborators: [builder], stage: reviewed, evidence: Tests passed, files: [layout.tsx]}',
      '  - {id: b, title: Internal, owner: this, evidence: Do not forward}','```','```ship','repos:',
      '  - repo: web','    gate: {step: a, result: green, summary: 30 passed, log: private.log}','```'].join('\n');
    const source={id:'builder',title:'Build',provider:'claude-code',worktreeId:null};
    const target={id:'qa',title:'Check',provider:'openai-codex',worktreeId:null};
    const task={stepId:'a',coordinatorSessionId:'lead'};
    const details={source,target,task,workspacePath:'/ws',note:'Check tabs.',includeEvidence:true,mode:'continue' as const};
    const preview=handoffPrompt(details,handoffContext(markdown,task,source.id));
    const confirm=vi.mocked(dialog.showMessageBox);
    const create=vi.fn(async(input:ClaimedQueuedPrompt)=>({...input,createdAt:1234}));
    const store=vi.spyOn(stores,'getQueuedPromptsStore').mockReturnValue({create} as never);
    const analytics=vi.spyOn(AnalyticsService,'getInstance').mockReturnValue({sendEvent:vi.fn()} as never);
    vi.mocked(getRunSheetSession).mockImplementation(async(id,workspacePath)=>({
      ...(id===source.id?source:target),id,workspacePath,worktreePath:id==='lead'?root:null,createdBySessionId:null,originalSpawnerSessionId:null,
    }));
    registerQueuedPromptHandlers({driveQueuedPrompts:vi.fn(),publishQueueStateToSync:vi.fn()} as unknown as AIServiceContext);
    const send=()=>handlers.get('ai:command-center-handoff')!({sender:{send:vi.fn(),isDestroyed:()=>false}}, {...details,preview});
    windows.set(1,senderWindow as unknown as Electron.BrowserWindow);
    windowStates.set(1,{workspacePath:'/ws'} as never);
    try {
      await mkdir(join(root,RUN_SHEET_DIR),{recursive:true});
      await writeFile(plan,markdown);
      expect(preview).toContain('30 passed');
      expect(preview).not.toMatch(/Do not forward|private.log/);
      expect(handoffContext(markdown,task,'unrelated')).toBeNull();
      confirm.mockReset().mockImplementationOnce(async()=>{
        await writeFile(plan,markdown.replace('Tests passed','Tests failed'));
        return {response:1,checkboxChecked:false};
      });
      expect(await send()).toMatchObject({success:false});
      expect(create).not.toHaveBeenCalled();
      await writeFile(plan,markdown);
      confirm.mockResolvedValue({response:1,checkboxChecked:false});
      expect(await send()).toMatchObject({success:true});
      expect(create.mock.calls[0][0].prompt).toBe(preview);
    } finally {
      windows.delete(1);windowStates.delete(1);
      store.mockRestore();analytics.mockRestore();confirm.mockReset();vi.mocked(getRunSheetSession).mockReset();
      await rm(root,{recursive:true,force:true});
    }
  });
  it('queues the exact confirmed handoff once and checks destination, stop and window changes', async () => {
    const driveQueuedPrompts = vi.fn(async () => ({kind:'nothing-pending' as const}));
    const publishQueueStateToSync = vi.fn(async()=>{});
    registerQueuedPromptHandlers({driveQueuedPrompts,publishQueueStateToSync} as unknown as AIServiceContext);
    const handler = handlers.get('ai:command-center-handoff')!;
    const source = {id:'builder',title:'Build UI',provider:'claude-code',worktreeId:null};
    const target = {id:'reviewer',title:'Review UI',provider:'openai-codex',worktreeId:null};
    const request = {workspacePath:'/ws',source,target,mode:'review',note:'Check narrow layouts.',includeEvidence:false,
      preview:'[Review handoff]\nFrom Build UI (builder)\nReview this work and report findings. Leave files unchanged.\n\nCheck narrow layouts.'};
    const send = (patch={})=>handler({sender:{send:vi.fn(),isDestroyed:()=>false}}, {...request,...patch});
    const confirm=vi.mocked(dialog.showMessageBox);
    confirm.mockReset().mockResolvedValue({response:1,checkboxChecked:false});
    const create=vi.fn(async(input:ClaimedQueuedPrompt & {sessionId:string}, current:()=>void)=>{
      current(); return {...input,createdAt:1234};
    });
    const store=vi.spyOn(stores,'getQueuedPromptsStore').mockReturnValue({create} as never);
    const analytics=vi.spyOn(AnalyticsService,'getInstance').mockReturnValue({sendEvent:vi.fn()} as never);
    let archived=false;
    vi.mocked(getRunSheetSession).mockImplementation(async (id,workspacePath)=>{
      if(workspacePath!=='/ws' || ![source.id,target.id].includes(id))return null;
      return {...(id===source.id?source:target),workspacePath,worktreePath:null,createdBySessionId:null,originalSpawnerSessionId:null,isArchived:id===target.id&&archived};
    });
    windows.set(1,senderWindow as unknown as Electron.BrowserWindow);
    windowStates.set(1,{workspacePath:'/ws'} as never);
    try {
      for(const patch of [{target:source},{target:{...target,id:'missing'}},{target:{...target,provider:'different'}},{preview:'changed'}, {workspacePath:'/closed'},{note:'  '}]) {
        expect(await send(patch)).toMatchObject({success:false});
      }
      expect(confirm).not.toHaveBeenCalled();
      confirm.mockResolvedValueOnce({response:0,checkboxChecked:false});
      expect(await send()).toMatchObject({cancelled:true});
      confirm.mockImplementationOnce(async()=>{archived=true;return {response:1,checkboxChecked:false};});
      expect(await send()).toMatchObject({success:false});
      archived=false;
      confirm.mockImplementationOnce(async()=>{beginSessionStop(target.id)();return {response:1,checkboxChecked:false};});
      expect(await send()).toMatchObject({success:false});
      confirm.mockImplementationOnce(async()=>{windowStates.delete(1);return {response:1,checkboxChecked:false};});
      expect(await send()).toMatchObject({success:false});
      windowStates.set(1,{workspacePath:'/ws'} as never);
      expect(create).not.toHaveBeenCalled();
      const pair=await Promise.all([send(),send()]);
      expect(pair.filter(r=>r.success)).toHaveLength(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).toMatchObject({sessionId:'reviewer',prompt:request.preview,documentContext:{promptProvenance:{actor:'human',originSessionId:'builder',origin:'session-orchestration'}}});
      expect(publishQueueStateToSync).toHaveBeenCalledWith('reviewer');
      expect(driveQueuedPrompts).toHaveBeenCalledWith('reviewer','/ws','renderer-trigger');
      setQueuePaused(target.id,true);
      expect(await send()).toMatchObject({success:true,message:expect.stringMatching(/paused/i)});
      expect(driveQueuedPrompts).toHaveBeenCalledTimes(1);
      publishQueueStateToSync.mockRejectedValueOnce(new Error('sync unavailable'));
      expect(await send()).toMatchObject({success:true,message:expect.stringMatching(/check/i)});
      expect(create).toHaveBeenCalledTimes(3);
    } finally {
      setQueuePaused(target.id,false); windows.delete(1);windowStates.delete(1);
      store.mockRestore();analytics.mockRestore();confirm.mockReset();vi.mocked(getRunSheetSession).mockReset();
    }
  });

  it('binds the confirmed action to an authorized session and never redirects a replacement turn', async () => {
    const driveQueuedPrompts = vi.fn(async () => ({kind:'nothing-pending' as const}));
    registerTurnControlHandlers({driveQueuedPrompts} as unknown as AIServiceContext);
    const handler = handlers.get('ai:command-center-control')!;
    const request = {workspacePath:'/ws',sessionId:'cc',action:'pause'};
    const confirm = vi.mocked(dialog.showMessageBox);
    const state = vi.spyOn(getSessionStateManager(), 'getSessionState');
    const session = {id:'cc',workspacePath:'/ws',provider:'claude-code',title:'Review'};
    const steerCurrentTurn = vi.fn(async () => ({delivered:true}));
    getProvider.mockReturnValue({getAgentCapabilities:()=>({midTurnInput:true}),steerCurrentTurn});
    const send = (change = {}) => handler({sender:{}}, {...request, ...change});
    const turn = (hostTurnId:string) => state.mockReturnValue({status:'running',hostTurnId,workspacePath:'/ws'} as never);
    windows.set(1, senderWindow as unknown as Electron.BrowserWindow);
    windowStates.set(1,{workspacePath:'/ws'} as never);
    try {
      turn('turn1');
      vi.mocked(AISessionsRepository.get).mockResolvedValue(session as never);
      confirm.mockReset().mockResolvedValue({response:1,checkboxChecked:false});
      expect(await send({workspacePath:'/closed'})).toMatchObject({success:false});
      expect(confirm).not.toHaveBeenCalled();
      confirm.mockResolvedValueOnce({response:0,checkboxChecked:false});
      expect(await send()).toMatchObject({cancelled:true});
      expect(await send()).toMatchObject({success:true});
      registerQueuedPromptHandlers(stubContext);
      expect(await handlers.get('ai:claimQueuedPrompt')!({},'cc','held')).toBeNull();
      expect(await send({action:'resume'})).toMatchObject({success:true});
      expect(driveQueuedPrompts).toHaveBeenCalledWith('cc','/ws','renderer-trigger');
      const redirect = {action:'redirect',hostTurnId:'turn1',message:'Review the tests'};
      expect(await send(redirect)).toMatchObject({success:true});
      expect(steerCurrentTurn).toHaveBeenCalledWith('cc','Review the tests');
      confirm.mockImplementationOnce(async () => {
        turn('turn2');
        return {response:1,checkboxChecked:false};
      });
      expect(await send(redirect)).toMatchObject({success:false});
      expect(await send({action:'stop',hostTurnId:'turn1'})).toMatchObject({success:false});
      expect(steerCurrentTurn).toHaveBeenCalledTimes(1);
    } finally {
      windows.delete(1);
      windowStates.delete(1);
      state.mockRestore();
      vi.mocked(AISessionsRepository.get).mockResolvedValue({provider:'claude-code'} as never);
    }
  });
});

describe('ai:steerCurrentTurn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerTurnControlHandlers(stubContext);
  });

  const steer = (message = 'also check the tests') => handlers.get('ai:steerCurrentTurn')!({}, 's1', message);

  it('delivers through a provider that declares mid-turn input', async () => {
    const steerCurrentTurn = vi.fn(async () => ({ delivered: true }));
    getProvider.mockReturnValue({ getAgentCapabilities: () => ({ midTurnInput: true }), steerCurrentTurn });

    await expect(steer()).resolves.toEqual({ delivered: true });
    expect(steerCurrentTurn).toHaveBeenCalledWith('s1', 'also check the tests');
  });

  it.each([
    ['same turn', true],
    ['replacement before IPC', false],
    ['replacement during lookup', false],
    ['missing identity', false],
    ['lost acknowledgement', null],
  ] as const)('binds Codex input to the turn observed at submit: %s', async (scenario, delivered) => {
    const manager = getSessionStateManager();
    const start = () => manager.startSession({ sessionId: 's1', workspacePath: '/ws' });
    let observed: string | undefined;
    const unsubscribe = manager.subscribe(event => {
      if (event.sessionId === 's1' && (event.type === 'session:started' || event.type === 'session:streaming')) {
        observed = event.hostTurnId;
      }
    });
    try {
      await start();
      const atSubmit = observed;
      expect(atSubmit).toBeTruthy();
      const draft = 'correction for A';
      const queued: string[] = [];
      const replace = async () => {
        await manager.endSession('s1');
        await start();
        expect(observed).toBeTruthy();
        expect(observed).not.toBe(atSubmit);
      };
      vi.mocked(AISessionsRepository.get).mockImplementationOnce(async () => {
        if (scenario === 'replacement during lookup') await replace();
        else await manager.updateActivity({ sessionId: 's1', status: 'running', isStreaming: true });
        return { provider: 'openai-codex' } as never;
      });
      const steerCurrentTurn = vi.fn(async () => {
        if (scenario === 'lost acknowledgement') throw new Error('transport closed');
        return { delivered: true };
      });
      getProvider.mockReturnValue({ getAgentCapabilities: () => ({ midTurnInput: true }), steerCurrentTurn });
      const sendQueuedNow = vi.fn();
      const onUnconfirmed = vi.fn();
      const onSteered = vi.fn();
      await submitWhileBusy({
        action: 'steer',
        submitting: { current: false },
        steer: async () => {
          if (scenario === 'replacement before IPC') await replace();
          const result = await handlers.get('ai:steerCurrentTurn')!({}, 's1', draft,
            scenario === 'missing identity' ? undefined : atSubmit);
          expect(result).toEqual({ delivered });
          return steerDelivery(result, true);
        },
        queue: async () => { queued.push(draft); return true; },
        sendQueuedNow, onUnconfirmed, onSteered, blocked: vi.fn(),
      });
      expect(queued).toEqual(delivered === false ? [draft] : []);
      expect(sendQueuedNow).not.toHaveBeenCalled();
      expect(onSteered).toHaveBeenCalledTimes(delivered === true ? 1 : 0);
      expect(onUnconfirmed).toHaveBeenCalledTimes(delivered === null ? 1 : 0);
      expect(steerCurrentTurn).toHaveBeenCalledTimes(delivered === false ? 0 : 1);
      if (delivered !== false) {
        expect(observed).toBe(atSubmit);
        expect(steerCurrentTurn).toHaveBeenCalledWith('s1', draft);
      }
    } finally {
      unsubscribe();
      await manager.endSession('s1');
    }
  });

  it('never calls a provider without mid-turn input', async () => {
    const steerCurrentTurn = vi.fn(async () => ({ delivered: true }));
    getProvider.mockReturnValue({ getAgentCapabilities: () => ({ midTurnInput: false }), steerCurrentTurn });

    await expect(steer()).resolves.toEqual({ delivered: false });
    expect(steerCurrentTurn).not.toHaveBeenCalled();
  });

  it('reports not delivered for an empty message, no live provider, or a failed write', async () => {
    const steerCurrentTurn = vi.fn(async () => ({ delivered: true }));
    getProvider.mockReturnValue({ getAgentCapabilities: () => ({ midTurnInput: true }), steerCurrentTurn });
    await expect(steer('   ')).resolves.toEqual({ delivered: false });
    expect(steerCurrentTurn).not.toHaveBeenCalled();

    getProvider.mockReturnValue(null);
    await expect(steer()).resolves.toEqual({ delivered: false });

    getProvider.mockReturnValue({
      getAgentCapabilities: () => ({ midTurnInput: true }),
      steerCurrentTurn: vi.fn(async () => { throw new Error('transport closed'); }),
    });
    await expect(steer()).resolves.toEqual({ delivered: false });
  });
});

describe('AIService metadata publication outcomes', () => {
  beforeEach(() => {
    resetPushOutcomeWarnings();
    vi.clearAllMocks();
    pushChange.mockResolvedValue({ published: false, reason: 'index disconnected' });
  });

  it.each(['read state', 'plan response'])('warns for unpublished %s without failing the local action', async (action) => {
    if (action === 'read state') {
      registerSessionHandlers(stubContext);
      await expect(handlers.get('ai:updateSessionMetadata')!({}, 's1', { metadata: { lastReadAt: 123 } })).resolves.toEqual({ success: true });
    } else {
      getProvider.mockReturnValue({ resolveExitPlanModeConfirmation: vi.fn() });
      registerInteractivePromptHandlers(stubContext);
      await expect(handlers.get('ai:exitPlanModeConfirmResponse')!({}, 'r1', 's1', { approved: false })).resolves.toEqual({ success: true });
    }
    expect(logger.main.warn).toHaveBeenCalledWith(expect.stringMatching(/s1.*index disconnected/));
  });

  it('warns when automatic context usage is not published', async () => {
    getProvider.mockReturnValue({
      async *sendMessage() { yield { type: 'complete', contextReport: { totalTokens: 100, contextWindow: 200000 } }; },
    });
    const service = Object.create(AIService.prototype);
    service.sessionManager = { loadSession: vi.fn(async () => ({ messages: [] })), updateSessionTokenUsage: vi.fn() };
    await service.runAutoContextCommand({ id: 's1', provider: 'claude-code' }, '/ws', { sender: { isDestroyed: () => false, send: vi.fn() } });
    expect(pushChange).toHaveBeenCalledTimes(1);
    expect(logger.main.warn).toHaveBeenCalledWith(expect.stringMatching(/s1.*index disconnected/));
  });
});

describe('AIService queued instructions', () => {
  it.each(['archived', 'lookup failure'])('dispatches an instruction after %s without a report timer', async scenario => {
    const service = Object.create(AIService.prototype);
    const row = { id: 'instruction', prompt: 'continue work', documentContext: {
      promptProvenance: { actor: 'agent', messageKind: 'instruction' },
    } };
    const queue = {
      listPending: vi.fn(async () => [row]), claim: vi.fn(async () => row),
      complete: vi.fn(async () => {}), fail: vi.fn(),
    };
    const recipient = vi.mocked(AISessionsRepository.get);
    if (scenario === 'archived') {
      recipient.mockResolvedValueOnce({ isArchived: true, provider: 'claude-code' } as NonNullable<Awaited<ReturnType<typeof recipient>>>);
    } else {
      recipient.mockRejectedValueOnce(new Error('session lookup unavailable'));
    }
    vi.spyOn(stores, 'getQueuedPromptsStore').mockReturnValue(queue as unknown as ReturnType<typeof stores.getQueuedPromptsStore>);
    vi.spyOn(getSessionStateManager(), 'startSession').mockResolvedValue(undefined);
    const window = { isDestroyed: () => false, webContents: { send: vi.fn(), mainFrame: {} } };
    service.sessionsProcessingQueue = new SessionProcessingGuard();
    service.queueWindowResolver = { resolve: async () => ({ kind: 'window', window, opened: false }) };
    service.sendMessageHandler = vi.fn(async () => ({ content: 'ok' }));
    service.continueQueuedPromptChain = vi.fn();
    service.publishQueueStateToSync = vi.fn();
    service.hooklessWatcher = { scheduleStop: vi.fn() };
    vi.spyOn(getSessionStateManager(), 'endSession').mockResolvedValue(undefined);
    try {
      const sent = await service.triggerQueuedPromptProcessingForSession('parent', '/ws', 'meta-agent');
      expect(sent).toBe(true);
      await vi.waitFor(() => expect(queue.complete).toHaveBeenCalledWith(row.id));
      expect(service.sendMessageHandler.mock.calls[0][1]).toContain(row.prompt);
      if (scenario === 'lookup failure') expect(logger.main.warn).toHaveBeenCalledWith(
        expect.stringContaining('provider lookup failed'), expect.any(Error),
      );
    } finally {
      service.queueDriveService?.dispose();
      vi.restoreAllMocks();
    }
  });
});
