// @vitest-environment node

import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pushChange: vi.fn(),
  released: new Set<string>(),
  send: vi.fn(),
  unwound: vi.fn(),
  tryDispatch: vi.fn(async () => false),
  requestQueueDrive: vi.fn(),
  // What the real registry asks of the vendor: provider, workspace, key and base URL.
  vendor: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
  // The keys that the pickers read from the credential vault.
  globalKeys: {} as Record<string, string>,
  providerFactory: {
    getProvider: vi.fn(),
    createProvider: vi.fn(),
  },
  stateManager: {
    startSession: vi.fn(),
    updateActivity: vi.fn(),
    endSession: vi.fn(),
    isSessionActive: vi.fn(() => false),
    // No follow-up adopted the turn's query: the not-executing publish proceeds.
    getSessionState: vi.fn(() => undefined),
    subscribe: vi.fn(() => () => {}),
  },
}));

// MessageStreamingHandler pulls in most of the main process. Everything below
// exists only to let it import; nothing here is under test.
vi.mock("electron", async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
}));

vi.mock("../../credentials/providerCredentials", () => ({
  getProviderCredentials: () => ({ availableKeys: () => mocks.globalKeys }),
}));

vi.mock("@nimbalyst/runtime/ai/server", () => ({
  ProviderFactory: mocks.providerFactory,
  ModelRegistry: {
    getDefaultModel: vi.fn(),
  },
  OpenAICodexProvider: {
    normalizeModelSelection: vi.fn((model: string) => model),
  },
  isAgentProvider: vi.fn((provider: string) => provider === "opencode" || provider === "openai-codex"),
  onAgentMessageBatch: vi.fn(() => vi.fn()),
  buildMetaAgentSystemPrompt: vi.fn(),
  buildDevAgentSystemPrompt: vi.fn(),
}));

vi.mock("@nimbalyst/runtime/ai/server/SessionStateManager", () => ({
  getSessionStateManager: vi.fn(() => mocks.stateManager),
}));

vi.mock("@nimbalyst/runtime/ai/server/utils/errorDetection", () => ({
  isBedrockToolSearchError: vi.fn(() => false),
}));

vi.mock("@nimbalyst/runtime/ai/server/effortLevels", () => ({
  resolveSessionEffortLevel: vi.fn(() => undefined),
  resolveThinkingMode: vi.fn(() => undefined),
  // The real registry calls it after it refreshes a Codex or Claude Code catalog.
  registerModelEffortLevels: vi.fn(),
}));

vi.mock("@nimbalyst/runtime/storage/repositories/AISessionsRepository", () => ({
  AISessionsRepository: { get: vi.fn() },
}));

vi.mock("@nimbalyst/runtime/ai/modelConstants", () => ({
  resolveClaudeCodeParentContextWindow: vi.fn(),
}));

vi.mock("@nimbalyst/runtime/types/MCPServerConfig", () => ({
  buildMcpSessionStatusSnapshot: vi.fn(() => ({})),
}));

vi.mock("../tools", () => ({
  toolRegistry: { getAll: vi.fn(() => []) },
}));

vi.mock("../providerResolution", () => ({
  resolveExtensionAgentRef: vi.fn(() => null),
  // OpenCode discovers its tools over MCP, so it is not a tool-loop provider.
  usesHostSuppliedToolLoop: vi.fn(() => false),
}));

vi.mock("../../../extensions/AgentProviderRegistry", () => ({
  getAgentProviderRegistry: vi.fn(),
}));

vi.mock("../../SoundNotificationService", () => ({
  SoundNotificationService: {
    getInstance: vi.fn(() => ({ playCompletionSound: vi.fn() })),
  },
}));

vi.mock("../../NotificationService", () => ({
  notificationService: { showNotification: vi.fn() },
}));

vi.mock("../../../../shared/notificationTitle", () => ({
  composeNotificationTitle: vi.fn(),
}));

vi.mock("../../../utils/logger", () => ({
  logger: {
    ai: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    main: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  },
}));

vi.mock("../../../window/WindowManager", () => ({
  windowStates: new Map(),
  findWindowByWorkspace: vi.fn(() => null),
}));

vi.mock("../../SessionFileTracker", () => ({
  sessionFileTracker: { trackUserMessage: vi.fn() },
}));

vi.mock("../../CodexEditWindowRegistry", () => ({
  codexEditWindowRegistry: { clearSession: vi.fn() },
  shouldOpenCodexEditWindow: vi.fn(() => false),
}));

vi.mock("../../ToolCallMatcher", () => ({
  toolCallMatcher: { matchSession: vi.fn(async () => 0) },
  unwrapShellCommand: vi.fn(),
}));

vi.mock("../../FeatureUsageService.ts", () => ({
  FeatureUsageService: {
    getInstance: vi.fn(() => ({ recordUsage: vi.fn() })),
  },
  FEATURES: {
    AI_PROMPT_SUBMITTED: "ai_prompt_submitted",
  },
}));

vi.mock("../../ToolUsageService", () => ({
  ToolUsageService: { getInstance: vi.fn() },
}));

vi.mock("../../../HistoryManager", () => ({
  historyManager: {},
}));

vi.mock("../../../file/WorkspaceEventBus", () => ({
  addGitignoreBypass: vi.fn(),
}));

vi.mock("../../SyncManager", () => ({
  getSyncProvider: vi.fn(() => ({ pushChange: mocks.pushChange })),
  isDesktopTrulyAway: vi.fn(() => false),
}));

vi.mock("../mobilePushRequest", () => ({
  requestMobilePush: vi.fn(),
}));

// The harness turn gate reads the session store and the queue; a turn here has no harness.
vi.mock("../harnessStop", () => ({
  checkHarnessTurnGate: vi.fn(async () => 'ok'),
  interruptIfHarnessStopped: vi.fn(async () => false),
}));
vi.mock("../supersedeOpenQuestions", () => ({
  supersedeOpenQuestions: vi.fn(async () => ({ superseded: [], skipped: [] })),
}));
vi.mock("../pendingPromptPersistence", () => ({
  setSessionPendingPrompt: vi.fn(),
  hasSessionPendingPrompt: vi.fn(() => false),
  onPendingPromptCleared: vi.fn(() => () => {}),
}));
vi.mock('../sessionInboxService', () => ({
  sessionInbox: { current: vi.fn(), begin: vi.fn(), end: vi.fn(async () => {}) },
}));
vi.mock('../../../mcp/httpServer', () => ({ updateDocumentState: vi.fn(), registerWorkspaceWindow: vi.fn() }));

vi.mock("../../AgentWorkflowService", () => ({
  getAgentWorkflowService: vi.fn(() => ({ ensureCodexExports: vi.fn(async () => {}) })),
}));

vi.mock("../../../mcp/metaAgentServer", () => ({
  getMetaAgentOpenAITools: vi.fn(),
}));

vi.mock("../../../mcp/devAgentTools", () => ({
  getDevAgentOpenAITools: vi.fn(),
  resolveDevToolScope: vi.fn(),
}));

vi.mock("../../MetaAgentService", () => ({
  MetaAgentService: { getInstance: vi.fn() },
}));

vi.mock("../wikiSkillAvailability", () => ({ isWikiSkillAvailable: () => false }));

vi.mock("../../../utils/store", () => ({
  getDefaultEffortLevel: vi.fn(() => undefined),
  getDefaultEffortLevelForModel: vi.fn(() => undefined),
  getDefaultThinkingMode: vi.fn(() => undefined),
  getAppSetting: vi.fn(() => undefined),
  shouldShowCommunityPopup: vi.fn(() => false),
  markCommunityPopupShown: vi.fn(),
  wasCommunityPopupShownThisLaunch: vi.fn(() => false),
  incrementCompletedSessionsWithTools: vi.fn(),
}));

vi.mock("../childSessionTakeover", () => ({
  disableParentNotificationsAfterDirectTakeover: vi.fn(),
}));

vi.mock("../sessionSettlePolicy", () => ({
  shouldSettleUnterminatedTurn: vi.fn(() => false),
}));

vi.mock('../waitRelease', () => ({
  isWaitReleased: (id: string) => mocks.released.has(id),
  clearWaitReleased: (id: string) => { mocks.released.delete(id); },
  noteReleasedTurnUnwound: mocks.unwound,
}));

vi.mock("../../tutorial/tutorialAnalytics", () => ({
  captureTutorialMilestone: vi.fn(),
}));

import { MessageStreamingHandler } from "../MessageStreamingHandler";
import { parseActionPromptsFile } from "../../ActionPromptParser";
import { ModelRegistry } from "@nimbalyst/runtime/ai/server/ModelRegistry";
import { logger } from '../../../utils/logger';
import { resolveClaudeCodeParentContextWindow } from '@nimbalyst/runtime/ai/modelConstants';
import { resetPushOutcomeWarnings } from '@nimbalyst/runtime/sync/pushOutcome';
import { shouldSettleUnterminatedTurn } from '../sessionSettlePolicy';

// The handler reads the model catalog through the real registry. Only the vendor fetch is
// replaced, so a test sees the questions that reach the vendor.
beforeEach(() => {
  // A reset, not a clear: a test can make the vendor never answer, and the next test must not inherit that.
  mocks.vendor.mockReset();
  mocks.globalKeys = {};
  ModelRegistry.clearCache();
  vi.spyOn(ModelRegistry as any, "fetchFreshModels").mockImplementation(mocks.vendor);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * OpenCode replaces its whole config on every `initialize`, which is how the
 * session model was lost in #730. This records both the initialize calls and
 * the config in force at the request boundary, which is what the turn runs.
 */
class RecordingProvider extends EventEmitter {
  config: Record<string, unknown> = {};
  initializeConfigs: Array<Record<string, unknown>> = [];
  requestConfigs: Array<Record<string, unknown>> = [];
  requestContexts: Array<Record<string, unknown>> = [];

  constructor(private readonly chunks: Array<Record<string, unknown>> = []) {
    super();
  }

  async initialize(config: Record<string, unknown>) {
    this.initializeConfigs.push(config);
    this.config = config;
  }

  registerToolHandler() {}

  getCapabilities() {
    return { supportsFileTools: true };
  }

  async *sendMessage(_message = "", context: Record<string, unknown> = {}) {
    this.requestContexts.push(context);
    this.requestConfigs.push(this.config);
    for (const chunk of this.chunks) yield chunk;
  }
}

function openCodeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "opencode-session",
    provider: "opencode",
    model: "opencode:anthropic/claude-sonnet-4",
    providerConfig: {},
    messages: [{ role: "assistant", content: "Existing turn", timestamp: 1 }],
    workspacePath: "/workspace",
    ...overrides,
  };
}

async function runTurn(options: {
  session: Record<string, unknown>;
  provider: RecordingProvider;
  sessionManager?: Record<string, unknown>;
  service?: Record<string, unknown>;
}) {
  mocks.providerFactory.createProvider.mockReturnValue(options.provider);

  const service = {
    sessionManager: {
      loadSession: vi.fn(async () => options.session),
      addMessage: vi.fn(),
      ...options.sessionManager,
    },
    analytics: { sendEvent: vi.fn() },
    sendMessageHandler: null,
    processingQueuedPromptIds: new Set(),
    matchDebounceTimers: new Map(),
    sessionsProcessingQueue: new Set(),
    documentContextService: {
      prepareContext: vi.fn(() => ({ documentContext: {}, userMessageAdditions: {} })),
    },
    hooklessWatcher: {
      ensureForSession: vi.fn(),
      stopForSession: vi.fn(),
      scheduleStop: vi.fn(),
    },
    getSettingsStore: vi.fn(),
    getNormalizedProviderSettings: () => ({ opencode: { hiddenModels: ['opencode:vendor/alpha-5'] } }),
    getApiKeyForProvider: vi.fn(() => undefined),
    buildClaudeCodeRuntimeConfig: vi.fn(),
    tryDispatchNextQueuedPrompt: mocks.tryDispatch,
    requestQueueDrive: mocks.requestQueueDrive,
    createToolHandler: vi.fn(() => vi.fn()),
    ...options.service,
  };

  await new MessageStreamingHandler(service as never).handle(
    { sender: { id: 7, isDestroyed: vi.fn(() => false), send: mocks.send } } as never,
    "Prompt",
    undefined,
    options.session.id as string,
    options.session.workspacePath as string
  );
}

describe("MessageStreamingHandler Codex speed", () => {
  it.each([
    ["gpt-6.3", "priority", "priority"],
    ["gpt-6.3", "default", "default"],
    ["gpt-6.3", null, undefined],
    ["gpt-6.3", "other", undefined],
    ["gpt-6.2", "priority", undefined],
    ["gpt-6.1", "default", undefined],
  ])("checks %s against the catalog that the picker read before applying %s", async (model, tier, expected) => {
    mocks.providerFactory.getProvider.mockReturnValue(null);
    mocks.vendor.mockResolvedValueOnce([
      { id: "openai-codex:gpt-6.3", supportsCodexFast: true },
      { id: "openai-codex:gpt-6.2" },
    ]);
    // The picker read the catalog earlier. The turn takes the models of that read.
    await ModelRegistry.getModelsForProvider("openai-codex", "/workspace");
    const provider = new RecordingProvider();
    await runTurn({
      session: openCodeSession({
        id: "codex-speed", provider: "openai-codex", model: `openai-codex:${model}`,
        metadata: { codexServiceTier: tier },
      }),
      provider,
    });
    expect(provider.requestContexts).toHaveLength(1);
    expect(provider.requestContexts[0].codexServiceTier).toBe(expected);
    expect(provider.requestConfigs[0]).not.toHaveProperty("codexServiceTier");
  });
});

describe("MessageStreamingHandler model catalog read", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
  });

  // A message never waits for a model check. The catalog is empty here and the vendor never
  // answers, so a turn that waited for the vendor would never start.
  it("runs the turn at once when the catalog is empty and the vendor never answers", async () => {
    mocks.vendor.mockImplementation(() => new Promise(() => undefined));
    const provider = new RecordingProvider();

    await runTurn({ session: openCodeSession({ id: "cold-catalog" }), provider });

    expect(provider.requestContexts).toHaveLength(1);
    expect(mocks.vendor).not.toHaveBeenCalled();
  });
});

describe("MessageStreamingHandler OpenCode turn config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
  });

  it("keeps the selected model through the final per-turn provider initialization", async () => {
    // #730 regressed because #800's final shared refresh replaced OpenCode's
    // whole config without the model.
    const provider = new RecordingProvider();
    const session = openCodeSession({ providerConfig: { maxTokens: 4096, temperature: 0.2 } });

    await runTurn({ session, provider });

    const expectedConfig = {
      apiKey: undefined,
      model: "anthropic/claude-sonnet-4",
      maxTokens: 4096,
      temperature: 0.2,
    };
    expect(provider.initializeConfigs).toEqual([expectedConfig, expectedConfig]);
    expect(provider.config).toBe(provider.initializeConfigs[1]);
    expect(provider.requestConfigs).toEqual([expectedConfig]);
    expect(mocks.providerFactory.createProvider).toHaveBeenCalledWith("opencode", session.id);
  });

  it("resolves an action's versionless selection at send time and keeps the saved choice", async () => {
    const catalog = vi.spyOn(ModelRegistry, 'getModelsForProvider').mockResolvedValue(
      ['vendor/alpha-4.9', 'other/alpha-8', 'vendor/alpha-4.10', 'vendor/alpha-5'].map(name =>
        ({ provider: 'opencode', name, id: 'opencode:' + name })),
    );
    try {
      const { actions } = parseActionPromptsFile('## Review\nmodel: opencode:vendor/alpha\n\nReview this.');
      const session = openCodeSession({ model: actions[0].config?.model });
      const provider = new RecordingProvider();
      await runTurn({ session, provider });
      expect(provider.requestConfigs[0].model).toBe('vendor/alpha-4.10');
      expect(session.model).toBe('opencode:vendor/alpha');
    } finally {
      catalog.mockRestore();
    }
  });

  it("carries the session role into the config the turn actually runs with", async () => {
    const provider = new RecordingProvider();

    await runTurn({
      session: openCodeSession({
        id: "opencode-role-session",
        metadata: { opencodeAgent: "plan" },
      }),
      provider,
    });

    expect(provider.requestConfigs).toEqual([
      expect.objectContaining({ model: "anthropic/claude-sonnet-4", agentRole: "plan" }),
    ]);
  });
});

describe("MessageStreamingHandler provisional title", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
  });

  it("titles a fresh session from its first prompt but keeps a title its caller assigned", async () => {
    const updateSessionTitle = vi.fn();
    for (const [id, hasBeenNamed] of [["fresh-session", false], ["caller-named-session", true]] as const) {
      await runTurn({
        session: openCodeSession({ id, messages: [], hasBeenNamed }),
        provider: new RecordingProvider(),
        sessionManager: { updateSessionTitle },
      });
    }

    expect(updateSessionTitle.mock.calls).toEqual([
      ["fresh-session", "Prompt", { force: true, markAsNamed: false }],
    ]);
  });
});

describe("MessageStreamingHandler OpenCode context usage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
  });

  it("persists usage with the resolved model context denominator", async () => {
    const updateSessionTokenUsage = vi.fn();

    await runTurn({
      session: openCodeSession({ id: "opencode-usage-session" }),
      provider: new RecordingProvider([{
        type: "complete",
        isComplete: true,
        usage: { input_tokens: 1_000, output_tokens: 200, total_tokens: 1_200 },
        contextFillTokens: 12_500,
        contextWindow: 200_000,
      }]),
      sessionManager: { updateSessionTokenUsage },
    });

    expect(updateSessionTokenUsage).toHaveBeenCalledWith("opencode-usage-session", {
      inputTokens: 1_000,
      outputTokens: 200,
      totalTokens: 1_200,
      dailyUsage: {
        sessionId: "opencode-usage-session",
        days: [{ day: expect.any(Number), tokens: 1_200, unpriced: true, costUSD: undefined }],
      },
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      contextWindow: 200_000,
      currentContext: { tokens: 12_500, contextWindow: 200_000 },
    });
  });

  it("drops the context reading that a compaction just invalidated", async () => {
    // The fill this turn reports is measured on the pre-boundary conversation,
    // so it is as stale as the stored one. Showing nothing until a turn
    // measures the summary beats leaving the session reading 90% after the one
    // action whose purpose is reducing context.
    const updateSessionTokenUsage = vi.fn();

    await runTurn({
      session: openCodeSession({
        id: "opencode-compaction-session",
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
          contextWindow: 200_000,
          currentContext: { tokens: 180_000, contextWindow: 200_000 },
        },
      }),
      provider: new RecordingProvider([{
        type: "complete",
        isComplete: true,
        usage: { input_tokens: 100, output_tokens: 20 },
        contextFillTokens: 180_000,
        contextWindow: 200_000,
        contextCompacted: true,
      }]),
      sessionManager: { updateSessionTokenUsage },
    });

    const persisted = updateSessionTokenUsage.mock.calls[0][1];
    expect(persisted.currentContext).toBeUndefined();
    // The denominator goes too, or the meter divides cumulative spend by the
    // window and reports a confident percentage that was never measured.
    expect(persisted.contextWindow).toBeUndefined();
    // Compaction reset the context, not what the session has spent.
    expect(persisted.totalTokens).toBe(132);
  });
});

describe('stream publication warnings', () => {
  class MetadataProvider extends RecordingProvider {
    async *sendMessage() {
      this.emit('session:metadata-updated', { sessionId: 'sync-session', metadata: { phase: 'implementing' } });
      yield* super.sendMessage();
    }
  }
  class RejectingProvider extends MetadataProvider {
    async *sendMessage(): AsyncGenerator<Record<string, unknown>> {
      yield* super.sendMessage();
      throw new Error('stream rejected');
    }
  }
  const chunks = [
    { type: 'context_usage', contextFillTokens: 100, contextWindow: 200000 },
    { type: 'complete', isComplete: true, usage: { input_tokens: 100, output_tokens: 10 },
      modelUsage: { sonnet: { contextWindow: 200000 } }, contextFillTokens: 110, contextWindow: 200000 },
  ];
  function turn(provider: RecordingProvider, providerType = 'opencode') {
    return runTurn({
      session: openCodeSession({ id: 'sync-session', provider: providerType,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextWindow: 200000 } }),
      provider, sessionManager: { updateSessionTokenUsage: vi.fn() },
    });
  }
  function expectWarnings(count: number) {
    expect(mocks.pushChange).toHaveBeenCalledTimes(count);
    expect(logger.main.warn).toHaveBeenCalledTimes(count);
    for (let i = 1; i <= count; i++) {
      expect(logger.main.warn).toHaveBeenCalledWith(expect.stringContaining(`session sync-session: disconnected-${i}`));
    }
  }
  beforeEach(() => {
    vi.clearAllMocks();
    resetPushOutcomeWarnings();
    mocks.providerFactory.getProvider.mockReturnValue(null);
    vi.mocked(resolveClaudeCodeParentContextWindow).mockReturnValue(200000);
    let publication = 0;
    mocks.pushChange.mockImplementation(async () => ({ published: false, reason: `disconnected-${++publication}` }));
  });
  it('reports all five publications during an OpenCode turn', async () => {
    await turn(new MetadataProvider(chunks));
    expectWarnings(5);
  });
  it('reports all five publications during a Claude turn', async () => {
    await turn(new MetadataProvider(chunks), 'claude-code');
    expectWarnings(5);
  });
  it('reports three publications when the provider emits an error', async () => {
    await turn(new MetadataProvider([{ type: 'error', error: 'turn failed' }]));
    expectWarnings(3);
  });
  it('reports three publications and preserves the stream rejection', async () => {
    await expect(turn(new RejectingProvider())).rejects.toThrow('stream rejected');
    expectWarnings(3);
  });
  it('does not block provider execution or chunks behind execution-state and live-context publishes', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    mocks.pushChange.mockImplementation(async (_id, change) => {
      if (change.metadata.isExecuting === true || change.metadata.currentContext) await pending;
      return { published: true };
    });
    let finished = false;
    const running = turn(new RecordingProvider([chunks[0]])).then(() => { finished = true; });
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(mocks.pushChange).toHaveBeenCalledTimes(3);
    release();
    await running;
  });
});

describe('a wait release is not a turn end', () => {
  const ID = 'released-session';
  const complete = { type: 'complete', isComplete: true, usage: { input_tokens: 100, output_tokens: 10 } };
  /** Marks the session as released while its turn runs, then reports that background work ended */
  class ReleasedProvider extends RecordingProvider {
    async *sendMessage(): AsyncGenerator<Record<string, unknown>> {
      mocks.released.add(ID);
      // Both listeners end an active session at once when no guard stops them.
      mocks.stateManager.isSessionActive.mockReturnValue(true);
      this.emit('subagents:drainSettled', { sessionId: ID });
      this.emit('teammates:allCompleted', { sessionId: ID });
      mocks.stateManager.isSessionActive.mockReturnValue(false);
      yield* super.sendMessage();
    }
  }
  class ThrowingReleasedProvider extends ReleasedProvider {
    async *sendMessage(): AsyncGenerator<Record<string, unknown>> {
      yield* super.sendMessage();
      throw new Error('stream closed');
    }
  }
  const turn = (provider: RecordingProvider) => runTurn({
    session: openCodeSession({ id: ID, provider: 'claude-code', tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextWindow: 200000 } }),
    provider, sessionManager: { updateSessionTokenUsage: vi.fn() },
  });
  const expectNoTurnEnd = () => {
    expect(mocks.stateManager.endSession).not.toHaveBeenCalled(); // no session:completed
    expect(mocks.stateManager.updateActivity).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' })); // no session:error
    expect(mocks.tryDispatch).not.toHaveBeenCalled(); // spec test 12
    expect(mocks.requestQueueDrive).not.toHaveBeenCalled();
    expect(mocks.pushChange.mock.calls.filter(([, change]) => change?.metadata?.hasPendingPrompt === false)).toEqual([]);
    expect(mocks.unwound).toHaveBeenCalledWith(ID);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.released.clear();
    mocks.providerFactory.getProvider.mockReturnValue(null);
    vi.mocked(resolveClaudeCodeParentContextWindow).mockReturnValue(200000);
    mocks.pushChange.mockImplementation(async () => ({ published: true }));
  });

  it('runs no turn-end effect when the released turn completes', async () => { // spec tests 10, 11, 12
    await turn(new ReleasedProvider([complete]));
    expectNoTurnEnd();
  });

  it('runs no turn-end effect when the released turn throws', async () => {
    await turn(new ThrowingReleasedProvider([complete])).catch(() => undefined);
    expectNoTurnEnd();
  });

  it('runs no turn-end effect when the released turn ends on an error chunk', async () => {
    vi.mocked(shouldSettleUnterminatedTurn).mockReturnValue(true);
    try {
      await turn(new ReleasedProvider([{ type: 'error', error: 'aborted' }]));
      expectNoTurnEnd();
    } finally {
      vi.mocked(shouldSettleUnterminatedTurn).mockReturnValue(false);
    }
  });

  /** Lists the payloads that the turn sent to the renderer on a channel */
  const sentOn = (channel: string) => mocks.send.mock.calls.filter(([name]) => name === channel).map(([, payload]) => payload);

  it('sends a released completion with waitReleased, and a normal one without it', async () => {
    await turn(new ReleasedProvider([complete]));
    expect(sentOn('ai:streamResponse')).toContainEqual(expect.objectContaining({ isComplete: true, waitReleased: true }));
    mocks.send.mockClear();
    mocks.released.clear();
    await turn(new RecordingProvider([complete]));
    const done = sentOn('ai:streamResponse').filter((payload: any) => payload.isComplete);
    expect(done).toHaveLength(1);
    expect(done[0]).not.toHaveProperty('waitReleased');
  });

  it('sends no ai:error for a released turn that ends on an error chunk or a throw', async () => {
    await turn(new ReleasedProvider([{ type: 'error', error: 'aborted' }]));
    expect(sentOn('ai:error')).toEqual([]);
    await turn(new ThrowingReleasedProvider([complete])).catch(() => undefined);
    expect(sentOn('ai:error')).toEqual([]);
  });

  it('still sends ai:error for a turn that is not released', async () => {
    await turn(new RecordingProvider([{ type: 'error', error: 'boom' }]));
    expect(sentOn('ai:error')).toHaveLength(1);
    class Throwing extends RecordingProvider {
      async *sendMessage(): AsyncGenerator<Record<string, unknown>> {
        yield* super.sendMessage();
        throw new Error('stream closed');
      }
    }
    await turn(new Throwing([complete])).catch(() => undefined);
    expect(sentOn('ai:error')).toHaveLength(2);
  });

  it('clears the mark at the next turn start, and that turn ends in the normal way', async () => {
    mocks.released.add(ID);
    await turn(new RecordingProvider([complete]));
    expect(mocks.released.has(ID)).toBe(false);
    expect(mocks.stateManager.endSession).toHaveBeenCalledWith(ID);
    expect(mocks.unwound).not.toHaveBeenCalled();
  });
});

describe('a permission answer and the session status', () => {
  /** Run one turn, then deliver the answer of its permission prompt. */
  async function answerAfterTurn(active: boolean) {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
    const provider = new RecordingProvider();
    const session = openCodeSession({ id: 'late-permission' });
    await runTurn({ session, provider });
    mocks.stateManager.updateActivity.mockClear();
    mocks.stateManager.updateActivity.mockResolvedValue(undefined);
    mocks.stateManager.isSessionActive.mockReturnValue(active);
    try {
      provider.emit('toolPermission:resolved', {
        requestId: 'request-1', sessionId: session.id, response: { decision: 'deny' }, timestamp: 1,
      });
    } finally {
      mocks.stateManager.isSessionActive.mockReturnValue(false);
    }
  }

  it('returns a live turn to running', async () => {
    await answerAfterTurn(true);
    expect(mocks.stateManager.updateActivity).toHaveBeenCalledWith(expect.objectContaining({ status: 'running' }));
  });

  // Stop denies the open prompts after it ends the session. That answer must not restart it.
  it('leaves a stopped session stopped', async () => {
    await answerAfterTurn(false);
    expect(mocks.stateManager.updateActivity).not.toHaveBeenCalled();
  });
});
