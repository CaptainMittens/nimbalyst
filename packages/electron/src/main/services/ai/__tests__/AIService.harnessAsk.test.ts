// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * A harness ask needs a person. An agent answers prompts through the shared
 * `AIService.respondToInteractivePrompt`, so that one function must refuse an
 * answer to a harness ask, for every provider, before it saves or delivers
 * anything. The prompt then stays pending until a person answers it.
 *
 * The providers here are fakes. The real Codex and OpenCode providers get
 * `getPendingPromptReason` in later tasks; this test only needs the shape.
 */

const { getProvider, reservePromptAnswer, dbQuery, getSession } = vi.hoisted(() => ({
  getProvider: vi.fn(),
  reservePromptAnswer: vi.fn(() => true),
  dbQuery: vi.fn(async () => ({ rows: [] })),
  getSession: vi.fn(),
}));

// Import-cost trims, copied from aiServiceIpcChannels.test.ts. The method under
// test never reaches any of these, but loading AIService.ts pulls them in.
vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on: vi.fn(), handle: vi.fn(), listenerCount: () => 0, emit: vi.fn() },
}));
vi.mock('../../../utils/ipcRegistry', () => ({
  safeHandle: () => {},
  safeOn: () => {},
  safeOnce: () => {},
  removeHandler: () => {},
  removeAllListeners: () => {},
  isHandlerRegistered: () => false,
}));
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  AIProvider: class {},
  GeminiAntigravityProvider: class {},
  OpenAICodexProvider: class {},
  ModelRegistry: {},
  ProviderFactory: { getProvider },
  SessionManager: class {},
  isAskUserQuestionProvider: () => false,
}));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../../utils/privateSettingsStore', () => ({ default: class {
  store: Record<string, unknown>;
  constructor(options: { defaults?: Record<string, unknown> } = {}) { this.store = options.defaults ?? {}; }
  get(key: string, fallback?: unknown) { return this.store[key] ?? fallback; }
  set(key: string, value: unknown) { this.store[key] = value; }
  onDidChange() { return () => {}; }
  onDidAnyChange() { return () => {}; }
} }));
vi.mock('../../../window/WindowManager', () => ({ getWindowId: () => undefined }));
vi.mock('../../TerminalSessionManager', () => ({ getTerminalSessionManager: () => undefined }));
vi.mock('../../../mcp/tools/backendToolHandler', () => ({ handleBackendTool: () => undefined }));
vi.mock('../../SyncManager', () => ({ getSyncProvider: () => ({ pushChange: vi.fn() }) }));
vi.mock('../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));

// The three things this test watches: the session lookup, the answer
// reservation, and the database write.
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: getSession, updateMetadata: vi.fn() },
}));
vi.mock('../PromptAnswerReservation', () => ({ reservePromptAnswer }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: { query: dbQuery } }));

import { AIService } from '../AIService';

const SESSION_ID = 'session-1';
const PROMPT_ID = 'prompt-1';

/** The method reads no instance state, so it runs on a bare object. */
function respond() {
  return AIService.prototype.respondToInteractivePrompt.call({}, {
    sessionId: SESSION_ID,
    promptId: PROMPT_ID,
    promptType: 'permission_request',
    response: { decision: 'allow', scope: 'once' },
    respondedBy: 'desktop',
  });
}

/** Make a session of this provider type, and a running fake provider for it. */
function fakeProvider(providerType: string, reason: string | undefined) {
  getSession.mockResolvedValue({ id: SESSION_ID, provider: providerType });
  const resolveToolPermission = vi.fn();
  getProvider.mockReturnValue({ getPendingPromptReason: () => reason, resolveToolPermission });
  return resolveToolPermission;
}

describe('respondToInteractivePrompt and a harness ask', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reservePromptAnswer.mockReturnValue(true);
  });

  it.each(['claude-code', 'openai-codex', 'opencode'])(
    'a harness-ask on a %s session is refused and stays pending',
    async (providerType) => {
      const resolveToolPermission = fakeProvider(providerType, 'harness-ask');

      expect(await respond()).toEqual({ success: false, error: 'A harness ask needs a human answer' });

      expect(reservePromptAnswer).not.toHaveBeenCalled();
      expect(dbQuery).not.toHaveBeenCalled();
      expect(resolveToolPermission).not.toHaveBeenCalled();
      expect(getProvider).toHaveBeenCalledWith(providerType, SESSION_ID);
    },
  );

  it('a normal permission request is still answered', async () => {
    const resolveToolPermission = fakeProvider('claude-code', undefined);

    expect((await respond()).success).toBe(true);

    expect(reservePromptAnswer).toHaveBeenCalledOnce();
    expect(resolveToolPermission).toHaveBeenCalledWith(PROMPT_ID, { decision: 'allow', scope: 'once' }, SESSION_ID, 'desktop');
  });

  it('a null provider is refused and the prompt stays pending', async () => {
    getSession.mockResolvedValue({ id: SESSION_ID, provider: 'claude-code' });
    getProvider.mockReturnValue(null);

    expect(await respond()).toEqual({ success: false, error: 'No provider is running for this session' });

    expect(reservePromptAnswer).not.toHaveBeenCalled();
    expect(dbQuery).not.toHaveBeenCalled();
  });
});
