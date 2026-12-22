// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * A harness ask needs a person. An agent answers prompts through the shared
 * `AIService.respondToInteractivePrompt`, so that one function must refuse an
 * answer to a harness ask, for every provider, before it saves or delivers
 * anything. The prompt then stays pending until a person answers it.
 *
 * The providers here are fakes. The real Codex and OpenCode providers get
 * `getPendingPromptReason` in later tasks; this test only needs the shape.
 */

const { getProvider, reservePromptAnswer, dbQuery, getSession, lateAnswer, endWait, listenerCount } = vi.hoisted(() => ({
  getProvider: vi.fn(),
  reservePromptAnswer: vi.fn(() => true),
  dbQuery: vi.fn(async (_sql: string, _params?: unknown[]): Promise<{ rows: Array<{ content: string }> }> => ({ rows: [] })),
  getSession: vi.fn(),
  lateAnswer: vi.fn(async () => 'resumed'),
  endWait: vi.fn(async (_id: string) => true),
  listenerCount: vi.fn((_channel: string) => 0),
}));

// Import-cost trims, copied from aiServiceIpcChannels.test.ts. The method under
// test never reaches any of these, but loading AIService.ts pulls them in.
vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on: vi.fn(), handle: vi.fn(), listenerCount, emit: vi.fn() },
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

vi.mock('../requestUserInputOrphanedAnswer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../requestUserInputOrphanedAnswer')>()),
  resumeWithLateAskUserQuestionAnswer: lateAnswer,
}));

vi.mock('../waitRelease', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../waitRelease')>()),
  endReleasedWait: endWait,
}));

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

describe('respondToInteractivePrompt and a plan approval', () => {
  const approve = () => AIService.prototype.respondToInteractivePrompt.call({}, {
    sessionId: SESSION_ID, promptId: PROMPT_ID, promptType: 'exit_plan_mode_request',
    response: { approved: true }, respondedBy: 'desktop',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getSession.mockResolvedValue({ id: SESSION_ID, provider: 'claude-code' });
  });

  // A saved answer hides the prompt, so a refused one must save nothing.
  it.each([
    ['no provider is running', null],
    ['the provider takes no plan answers', {}],
    ['the agent stopped and no longer waits', { hasPendingExitPlanModeConfirmation: () => false, resolveExitPlanModeConfirmation: vi.fn() }],
  ])('saves nothing when %s, so the plan stays pending', async (_label, provider) => {
    getProvider.mockReturnValue(provider);

    expect(await approve()).toEqual({ success: false, error: expect.stringContaining('no longer waits for this plan') });

    expect(dbQuery).not.toHaveBeenCalled();
  });

  it('saves and delivers the approval when the agent waits for it', async () => {
    const resolveExitPlanModeConfirmation = vi.fn();
    getProvider.mockReturnValue({ hasPendingExitPlanModeConfirmation: (id: string) => id === PROMPT_ID, resolveExitPlanModeConfirmation });

    expect(await approve()).toEqual({ success: true });

    expect(dbQuery).toHaveBeenCalledOnce();
    expect(resolveExitPlanModeConfirmation).toHaveBeenCalledExactlyOnceWith(PROMPT_ID, { approved: true }, SESSION_ID, 'desktop');
  });
});

/** The raw `claude-code` assistant row that production saves for an AskUserQuestion call. */
const QUESTION_ROW = {
  content: JSON.stringify({
    type: 'assistant',
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [{
        type: 'tool_use',
        id: PROMPT_ID,
        name: 'mcp__nimbalyst__AskUserQuestion',
        input: { questions: [{ question: 'Q', header: 'Next step', multiSelect: false, options: [] }] },
      }],
    },
  }),
};

/** Returns the saved rows that hold every LIKE pattern of a SELECT, as the database does. */
function selectLike(sql: string, params: unknown[] = [], saved: Array<{ content: string }>) {
  if (!sql.trim().startsWith('SELECT')) return [];
  const patterns = [...sql.matchAll(/LIKE '([^']*)'/g)].map((match) => match[1]!)
    .concat(params.filter((param): param is string => typeof param === 'string' && param.includes('%')));
  return saved.filter((row) => patterns.every((pattern) => pattern.split('%').every((part) => row.content.includes(part))));
}

describe('respondToInteractivePrompt and a question with no live waiter', () => {
  const answer = (response: Record<string, unknown> = { answers: { Q: 'A' } }) => AIService.prototype.respondToInteractivePrompt.call({}, {
    sessionId: SESSION_ID, promptId: PROMPT_ID, promptType: 'ask_user_question_request',
    response, respondedBy: 'desktop',
  });
  const cancelled = { answers: {}, cancelled: true };
  let savedRows: Array<{ content: string }> = [];
  beforeEach(() => {
    vi.clearAllMocks();
    listenerCount.mockReturnValue(0);
    reservePromptAnswer.mockReturnValue(true);
    getSession.mockResolvedValue({ id: SESSION_ID, provider: 'claude-code', workspacePath: '/ws' });
    getProvider.mockReturnValue({});
    savedRows = [QUESTION_ROW];
    dbQuery.mockImplementation(async (sql: string, params?: unknown[]) => ({ rows: selectLike(sql, params, savedRows) }));
  });
  afterEach(() => { dbQuery.mockReset(); dbQuery.mockResolvedValue({ rows: [] }); });

  it('starts the session again with the answer of a parent session', async () => { // spec test 9
    expect(await answer()).toEqual({ success: true });
    expect(lateAnswer.mock.calls).toEqual([[{
      sessionId: SESSION_ID, questionId: PROMPT_ID, answers: { Q: 'A' },
      session: expect.objectContaining({ provider: 'claude-code', workspacePath: '/ws' }),
    }]]);
  });

  it('keeps Question not found for an id with no saved question row', async () => {
    savedRows = [];
    expect(await answer()).toEqual({ success: false, error: 'Question not found' });
    expect(lateAnswer).not.toHaveBeenCalled();
  });

  it('refuses an answer to a question that has its final result', async () => {
    lateAnswer.mockResolvedValueOnce('already-answered');
    expect(await answer()).toEqual({ success: false, error: 'Question already answered' });
  });

  it('starts no late-answer turn for a session of another provider', async () => { // spec rule 1
    getSession.mockResolvedValue({ id: SESSION_ID, provider: 'openai-codex', workspacePath: '/ws' });
    await answer();
    expect(lateAnswer).not.toHaveBeenCalled();
  });

  it('ends the released wait when a parent session cancels a question with a saved row', async () => {
    expect(await answer(cancelled)).toEqual({ success: true });
    expect(endWait).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
    expect(lateAnswer).not.toHaveBeenCalled();
  });

  it('does not end the wait for a cancel of an id with no saved question row', async () => {
    savedRows = [];
    expect(await answer(cancelled)).toEqual({ success: false, error: 'Question not found' });
    expect(endWait).not.toHaveBeenCalled();
  });

  it('does not end the wait for an answer that is not cancelled, on a session of another provider', async () => {
    getSession.mockResolvedValue({ id: SESSION_ID, provider: 'openai-codex', workspacePath: '/ws' });
    expect(await answer()).toEqual({ success: true });
    expect(endWait).not.toHaveBeenCalled();
  });

  it.each([
    ['an answer waiter', `ask-user-question-response:${SESSION_ID}:${PROMPT_ID}`],
    ['a session fallback waiter', `ask-user-question:${SESSION_ID}`],
  ])('does not end the wait when %s took the cancel', async (_label, channel) => {
    listenerCount.mockImplementation((name: string) => (name === channel ? 1 : 0));
    expect(await answer(cancelled)).toEqual({ success: true });
    expect(endWait).not.toHaveBeenCalled();
  });
});
