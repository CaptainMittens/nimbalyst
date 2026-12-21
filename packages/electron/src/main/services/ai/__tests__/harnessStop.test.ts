// @vitest-environment node

/**
 * Stop and resume of a harnessed session, against the real harnessStop, the real
 * MessageStreamingHandler.handle and the real AIService.tryDispatchNextQueuedPrompt.
 * Only the database, the queue store, the transcript store and the providers are doubles.
 * The SQL itself runs on both real backends in harnessStop.realStore.test.ts.
 */

import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callLog: [] as string[],
  released: new Set<string>(),
  metadata: {} as Record<string, unknown>,
  session: { id: 's1', provider: 'opencode', workspacePath: '/workspace', providerConfig: {} as Record<string, unknown>, messages: [{ role: 'assistant', content: 'Existing turn', timestamp: 1 }] },
  stack: { layers: [] as unknown[] },
  onGetHarness: null as null | (() => void),
  failAllPendingForSession: vi.fn(async () => 0),
  interruptCurrentTurn: vi.fn(async (_id: string) => ({ success: true })),
  dispatch: vi.fn(async () => true),
  startTurn: vi.fn(),
  isStopped: (_id: string): boolean => false,
  providerFactory: { getProvider: vi.fn(), createProvider: vi.fn() },
  endReleasedWait: vi.fn(async (id: string) => mocks.released.delete(id)),
  stateManager: {
    startSession: vi.fn(), updateActivity: vi.fn(), endSession: vi.fn(), interruptSession: vi.fn(),
    isSessionActive: vi.fn(() => false), getSessionState: vi.fn(() => undefined),
  },
}));

vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { fromWebContents: vi.fn(() => null), getAllWindows: vi.fn(() => []) },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}));

vi.mock('@nimbalyst/runtime/ai/server', () => ({
  AIProvider: class {},
  GeminiAntigravityProvider: class {},
  SessionManager: class {},
  isAskUserQuestionProvider: () => false,
  ProviderFactory: mocks.providerFactory,
  ModelRegistry: { getModelsForProvider: vi.fn(async () => []), getDefaultModel: vi.fn() },
  OpenAICodexProvider: { normalizeModelSelection: vi.fn((model: string) => model) },
  isAgentProvider: vi.fn(() => true),
  onAgentMessageBatch: vi.fn(() => vi.fn()),
  buildMetaAgentSystemPrompt: vi.fn(),
  buildDevAgentSystemPrompt: vi.fn(),
}));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: vi.fn(() => mocks.stateManager) }));
vi.mock('@nimbalyst/runtime/ai/server/utils/errorDetection', () => ({ isBedrockToolSearchError: vi.fn(() => false) }));
vi.mock('@nimbalyst/runtime/ai/server/effortLevels', () => ({
  resolveEffortLevel: vi.fn(() => undefined),
  resolveSessionEffortLevel: vi.fn(() => undefined),
  resolveThinkingMode: vi.fn(() => undefined),
}));
vi.mock('@nimbalyst/runtime/ai/modelConstants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nimbalyst/runtime/ai/modelConstants')>()),
  resolveClaudeCodeParentContextWindow: vi.fn(),
}));
vi.mock('@nimbalyst/runtime/types/MCPServerConfig', () => ({ buildMcpSessionStatusSnapshot: vi.fn(() => ({})) }));

// The four doubles the stop path talks to.
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: vi.fn(async (id: string) => ({ id, provider: mocks.session.provider, metadata: mocks.metadata })) },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { create: vi.fn(async () => { mocks.callLog.push('row'); }) },
}));
vi.mock('@nimbalyst/runtime/ai/server/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nimbalyst/runtime/ai/server/harness')>()),
  getSessionHarness: vi.fn(async () => { mocks.onGetHarness?.(); return mocks.stack; }),
}));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({
  database: {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (mocks.isStopped('s1')) mocks.callLog.push('flag');
      mocks.callLog.push('metadata');
      if (sql.includes(' - ')) delete mocks.metadata.stoppedBy;
      else Object.assign(mocks.metadata, JSON.parse(params[0] as string));
      return { rows: [{ id: 's1' }] };
    }),
  },
}));
vi.mock('../../RepositoryManager', () => ({
  getQueuedPromptsStore: () => ({
    failAllPendingForSession: async (...args: unknown[]) => { mocks.callLog.push('queue'); return mocks.failAllPendingForSession(...(args as [])); },
  }),
}));
vi.mock('../waitRelease', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../waitRelease')>()),
  isWaitReleased: (id: string) => mocks.released.has(id),
  endReleasedWait: mocks.endReleasedWait,
}));
vi.mock('../queuedPromptDispatcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../queuedPromptDispatcher')>()),
  tryClaimAndDispatchNextQueuedPrompt: mocks.dispatch,
}));

// Import-cost trims, as in the other MessageStreamingHandler and AIService tests.
vi.mock('../../../utils/ipcRegistry', () => ({
  safeHandle: () => {}, safeOn: () => {}, safeOnce: () => {}, removeHandler: () => {},
  removeAllListeners: () => {}, isHandlerRegistered: () => false,
}));
vi.mock('../../../utils/privateSettingsStore', () => ({ default: class {
  store: Record<string, unknown> = {};
  get(key: string, fallback?: unknown) { return this.store[key] ?? fallback; }
  set(key: string, value: unknown) { this.store[key] = value; }
  onDidChange() { return () => {}; }
  onDidAnyChange() { return () => {}; }
} }));
vi.mock('../../../utils/logger', () => ({
  logger: {
    ai: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    main: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  },
}));
vi.mock('../../../window/WindowManager', () => ({
  windowStates: new Map(), findWindowByWorkspace: vi.fn(() => null), getWindowId: () => undefined,
}));
vi.mock('../tools', () => ({ toolRegistry: { getAll: vi.fn(() => []) } }));
vi.mock('../providerResolution', () => ({
  resolveExtensionAgentRef: vi.fn(() => null), usesHostSuppliedToolLoop: vi.fn(() => false),
}));
vi.mock('../../../extensions/AgentProviderRegistry', () => ({ getAgentProviderRegistry: vi.fn() }));
vi.mock('../../SoundNotificationService', () => ({ SoundNotificationService: { getInstance: vi.fn(() => ({ playCompletionSound: vi.fn() })) } }));
vi.mock('../../NotificationService', () => ({ notificationService: { showNotification: vi.fn() } }));
vi.mock('../../../../shared/notificationTitle', () => ({ composeNotificationTitle: vi.fn() }));
vi.mock('../../SessionFileTracker', () => ({ sessionFileTracker: { trackUserMessage: vi.fn() } }));
vi.mock('../../CodexEditWindowRegistry', () => ({ codexEditWindowRegistry: { clearSession: vi.fn() }, shouldOpenCodexEditWindow: vi.fn(() => false) }));
vi.mock('../../ToolCallMatcher', () => ({ toolCallMatcher: { matchSession: vi.fn(async () => 0) }, unwrapShellCommand: vi.fn() }));
vi.mock('../../FeatureUsageService.ts', () => ({
  FeatureUsageService: { getInstance: vi.fn(() => ({ recordUsage: vi.fn() })) },
  FEATURES: { AI_PROMPT_SUBMITTED: 'ai_prompt_submitted' },
}));
vi.mock('../../ToolUsageService', () => ({ ToolUsageService: { getInstance: vi.fn() } }));
vi.mock('../../../HistoryManager', () => ({ historyManager: {} }));
vi.mock('../../SyncManager', () => ({
  getSyncProvider: vi.fn(() => ({ pushChange: vi.fn() })), isDesktopTrulyAway: vi.fn(() => false),
}));
vi.mock('../mobilePushRequest', () => ({ requestMobilePush: vi.fn() }));
vi.mock('../supersedeOpenQuestions', () => ({ supersedeOpenQuestions: vi.fn(async () => ({ superseded: [], skipped: [] })) }));
vi.mock('../pendingPromptPersistence', () => ({
  setSessionPendingPrompt: vi.fn(), hasSessionPendingPrompt: vi.fn(() => false), onPendingPromptCleared: vi.fn(() => () => {}),
}));
vi.mock('../sessionInboxService', () => ({ sessionInbox: { current: vi.fn(), begin: vi.fn(), end: vi.fn(async () => {}) } }));
vi.mock('../../../mcp/httpServer', () => ({ updateDocumentState: vi.fn(), registerWorkspaceWindow: vi.fn() }));
vi.mock('../../AgentWorkflowService', () => ({ getAgentWorkflowService: vi.fn() }));
vi.mock('../../../mcp/metaAgentServer', () => ({ getMetaAgentOpenAITools: vi.fn() }));
vi.mock('../../../mcp/devAgentTools', () => ({ getDevAgentOpenAITools: vi.fn(), resolveDevToolScope: vi.fn() }));
vi.mock('../../MetaAgentService', () => ({ MetaAgentService: { getInstance: vi.fn() } }));
vi.mock('../wikiSkillAvailability', () => ({ isWikiSkillAvailable: () => false }));
vi.mock('../../../utils/store', () => ({
  getDefaultEffortLevel: vi.fn(() => undefined), getDefaultEffortLevelForModel: vi.fn(() => undefined),
  getDefaultThinkingMode: vi.fn(() => undefined),
  getAppSetting: vi.fn(() => undefined), shouldShowCommunityPopup: vi.fn(() => false),
  markCommunityPopupShown: vi.fn(), wasCommunityPopupShownThisLaunch: vi.fn(() => false),
  incrementCompletedSessionsWithTools: vi.fn(),
}));
vi.mock('../childSessionTakeover', () => ({ disableParentNotificationsAfterDirectTakeover: vi.fn() }));
vi.mock('../sessionSettlePolicy', () => ({ shouldSettleUnterminatedTurn: vi.fn(() => false) }));
vi.mock('../../tutorial/tutorialAnalytics', () => ({ captureTutorialMilestone: vi.fn() }));
vi.mock('../../externalSessions/ExternalSessionService', () => ({ claimExternalSessionForLocalExecution: vi.fn(async () => {}) }));
vi.mock('../../TerminalSessionManager', () => ({ getTerminalSessionManager: () => undefined }));
vi.mock('../../../mcp/tools/backendToolHandler', () => ({ handleBackendTool: () => undefined }));
vi.mock('../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));

import { MessageStreamingHandler } from '../MessageStreamingHandler';
import { AIService } from '../AIService';
import { dispatchClaimedQueuedPrompt, SessionProcessingGuard } from '../queuedPromptDispatcher';
import { logger } from '../../../utils/logger';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import {
  clearHarnessStoppedFlag, hydrateStoppedFlag, isHarnessStopped, markHarnessStopped,
  resumeSessionByHarness, setHarnessInterrupter, stopSessionByHarness,
} from '../harnessStop';
import { HarnessUnsupportedError } from '@nimbalyst/runtime/ai/server/harness';

mocks.isStopped = isHarnessStopped;

/** Records every turn start (`sendMessage`) and yields chunks the handler ignores. */
class RecordingProvider extends EventEmitter {
  async initialize() {}
  registerToolHandler() {}
  getCapabilities() { return { supportsFileTools: true }; }
  async *sendMessage() {
    mocks.startTurn();
    yield { type: 'prompt_suggestion' };
  }
}

const STOPPED_MESSAGE = 'This session is stopped by its harness';
const queuedIds = new Set<string>();

async function handle(overrides: Record<string, unknown> = {}, documentContext?: Record<string, unknown>) {
  const session = { ...mocks.session, metadata: mocks.metadata, ...overrides };
  mocks.providerFactory.createProvider.mockReturnValue(new RecordingProvider());
  const service = {
    sessionManager: { loadSession: vi.fn(async () => session), addMessage: vi.fn() },
    analytics: { sendEvent: vi.fn() },
    sendMessageHandler: null,
    processingQueuedPromptIds: queuedIds,
    matchDebounceTimers: new Map(),
    sessionsProcessingQueue: new Set(),
    documentContextService: { prepareContext: vi.fn(() => ({ documentContext: {}, userMessageAdditions: {} })) },
    hooklessWatcher: { ensureForSession: vi.fn(), stopForSession: vi.fn(), scheduleStop: vi.fn() },
    getSettingsStore: vi.fn(),
    getApiKeyForProvider: vi.fn(() => undefined),
    buildClaudeCodeRuntimeConfig: vi.fn(),
    tryDispatchNextQueuedPrompt: vi.fn(async () => false),
    requestQueueDrive: vi.fn(),
    createToolHandler: vi.fn(() => vi.fn()),
  };
  const sender = { id: 7, isDestroyed: vi.fn(() => false), send: vi.fn() };
  return new MessageStreamingHandler(service as never).handle({ sender } as never, 'Prompt', documentContext as never, 's1', '/workspace');
}

describe('harness stop and resume', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.callLog.length = 0;
    mocks.released.clear();
    for (const key of Object.keys(mocks.metadata)) delete mocks.metadata[key];
    mocks.stack = { layers: [] };
    mocks.onGetHarness = null;
    queuedIds.clear();
    mocks.providerFactory.getProvider.mockReturnValue(null);
    clearHarnessStoppedFlag('s1');
    setHarnessInterrupter(async (id) => { mocks.callLog.push('interrupt'); return mocks.interruptCurrentTurn(id); });
  });

  it('1 stop sets the flag before it writes metadata.stoppedBy', async () => {
    await stopSessionByHarness('s1', 'r');
    expect(mocks.callLog).toEqual(['flag', 'metadata', 'row', 'queue', 'interrupt']);
    expect(mocks.metadata.stoppedBy).toMatchObject({ by: 'harness', reason: 'r' });
  });

  it('2 handle starts no turn while stopped (SC11)', async () => {
    await stopSessionByHarness('s1', 'r');
    await expect(handle()).rejects.toThrow(STOPPED_MESSAGE);
    expect(mocks.startTurn).not.toHaveBeenCalled();
    await resumeSessionByHarness('s1');
    await handle();
    expect(mocks.startTurn).toHaveBeenCalledTimes(1);
  });

  it('3 a queued prompt starts no turn', async () => {
    const ai = Object.create(AIService.prototype);
    await ai.tryDispatchNextQueuedPrompt('s1', '/workspace', null, 'test');
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    mocks.dispatch.mockClear();
    await stopSessionByHarness('s1', 'r');
    await expect(ai.tryDispatchNextQueuedPrompt('s1', '/workspace', null, 'test')).resolves.toBe(false);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('4 stop clears the queue and interrupts', async () => {
    await stopSessionByHarness('s1', 'r');
    expect(mocks.failAllPendingForSession).toHaveBeenCalledWith('s1', 'r');
    expect(mocks.interruptCurrentTurn).toHaveBeenCalledWith('s1');
  });

  it('5 resume clears stoppedBy', async () => {
    await stopSessionByHarness('s1', 'r');
    await resumeSessionByHarness('s1');
    expect(mocks.metadata.stoppedBy).toBeUndefined();
    expect(isHarnessStopped('s1')).toBe(false);
  });

  it('6 an import stamped on copilot-cli has its turn refused by handle', async () => {
    mocks.stack = { layers: [{ source: 'workspace', path: '/p/a.harness', sha256: 'aa', text: 'one' }] };
    await expect(handle({ provider: 'copilot-cli', providerConfig: { imported: true } })).rejects.toThrow(HarnessUnsupportedError);
    expect(mocks.startTurn).not.toHaveBeenCalled();
  });

  it('7 the first streamed message of a stopped session is interrupted', async () => {
    // The stop arrives after the turn gate: the stack read is the last step of the gate.
    mocks.onGetHarness = () => markHarnessStopped('s1', 'late');
    await handle();
    expect(mocks.startTurn).toHaveBeenCalledTimes(1);
    expect(mocks.interruptCurrentTurn).toHaveBeenCalledTimes(1);
  });

  it('8 after a restart hydrateStoppedFlag sets the flag from metadata.stoppedBy', async () => {
    mocks.metadata.stoppedBy = { by: 'harness', reason: 'r', at: 1 };
    expect(isHarnessStopped('s1')).toBe(false);
    await hydrateStoppedFlag('s1');
    expect(isHarnessStopped('s1')).toBe(true);
    await expect(handle()).rejects.toThrow(STOPPED_MESSAGE);
    expect(mocks.startTurn).not.toHaveBeenCalled();
  });

  it('8b handle sets the flag from the metadata it already loaded, with no second read', async () => {
    mocks.metadata.stoppedBy = { by: 'harness', reason: 'r', at: 1 };
    await expect(handle()).rejects.toThrow(STOPPED_MESSAGE);
    expect(AISessionsRepository.get).not.toHaveBeenCalled();
    expect(isHarnessStopped('s1')).toBe(true);
  });

  it('8c the stop state is read from SQLite JSON text, and a broken stored value is no stop', async () => {
    mocks.metadata.stoppedBy = JSON.stringify({ by: 'harness', reason: 'r', at: 1 });
    await expect(handle()).rejects.toThrow(STOPPED_MESSAGE);
    expect(isHarnessStopped('s1')).toBe(true);

    clearHarnessStoppedFlag('s1');
    mocks.metadata.stoppedBy = '{not json';
    await hydrateStoppedFlag('s1');
    expect(isHarnessStopped('s1')).toBe(false);
  });

  it('9 a refused turn throws, so a claimed queued prompt is failed and not completed', async () => {
    await stopSessionByHarness('s1', 'r');
    const queueStore = { listPending: vi.fn(), claim: vi.fn(), complete: vi.fn(async () => {}), fail: vi.fn(async () => {}) };
    await dispatchClaimedQueuedPrompt({
      claimed: { id: 'p1', prompt: 'Prompt' },
      continueQueuedPromptChain: async () => {},
      logError: vi.fn(),
      onPromptClaimed: vi.fn(),
      processingSet: new SessionProcessingGuard(),
      queueStore,
      sendMessageHandler: (_event, _message, documentContext) => handle({}, documentContext as Record<string, unknown>),
      sessionId: 's1',
      source: 'test',
      startSession: async () => {},
      targetWindow: { webContents: {} } as never,
      workspacePath: '/workspace',
    });
    await vi.waitFor(() => expect(queueStore.fail).toHaveBeenCalledWith('p1', STOPPED_MESSAGE));
    expect(queueStore.complete).not.toHaveBeenCalled();
    expect(queuedIds.size).toBe(0);
  });

  it('10 a throwing transcript write still fails the queue and interrupts', async () => {
    vi.mocked(AgentMessagesRepository.create).mockRejectedValueOnce(new Error('disk full'));
    await expect(stopSessionByHarness('s1', 'r')).resolves.toBeUndefined();
    expect(mocks.failAllPendingForSession).toHaveBeenCalledWith('s1', 'r');
    expect(mocks.interruptCurrentTurn).toHaveBeenCalledWith('s1');
    expect(logger.main.error).toHaveBeenCalledWith(expect.stringContaining('stop row'), expect.any(Error));
  });

  it('11 a second hydrate for the same id reads no store', async () => {
    await hydrateStoppedFlag('s1');
    await hydrateStoppedFlag('s1');
    expect(AISessionsRepository.get).toHaveBeenCalledTimes(1);
  });

  it('12 a read error in the dispatch path is logged and starts no turn', async () => {
    const ai = Object.create(AIService.prototype);
    vi.mocked(AISessionsRepository.get).mockRejectedValueOnce(new Error('store down'));
    await expect(ai.tryDispatchNextQueuedPrompt('s1', '/workspace', null, 'test')).resolves.toBe(false);
    expect(logger.main.warn).toHaveBeenCalledWith(expect.stringContaining('provider lookup failed'), expect.any(Error));
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('13 a released session keeps the queue chain closed after its turn', async () => {
    const ai = Object.create(AIService.prototype);
    await ai.tryDispatchNextQueuedPrompt('s1', '/workspace', null, 'test');
    const [options] = mocks.dispatch.mock.calls[0] as unknown as [{ isLeadTurnPending: () => boolean }];
    expect(options.isLeadTurnPending()).toBe(false);
    mocks.released.add('s1');
    expect(options.isLeadTurnPending()).toBe(true);
  });

  it('14 Stop ends a released wait with one idle step', async () => { // spec test 14
    mocks.released.add('s1');
    const ai = Object.create(AIService.prototype);
    await ai.forceSessionIdleOnCancel('s1');
    expect(mocks.endReleasedWait).toHaveBeenCalledWith('s1');
    expect(mocks.stateManager.interruptSession).not.toHaveBeenCalled();
  });
});
