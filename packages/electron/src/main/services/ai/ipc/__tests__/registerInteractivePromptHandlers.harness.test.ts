// @vitest-environment node
/**
 * The desktop answer to a tool permission prompt. A harness "ask" is human-only,
 * so a person's "always" must reach the provider as "once". A normal prompt is
 * not touched.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  provider: {
    resolveToolPermission: vi.fn(),
    getPendingPromptReason: vi.fn(),
  },
}));

vi.mock('electron', () => ({ ipcMain: { listenerCount: () => 0, emit: vi.fn() } }));
vi.mock('../../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../../../utils/ipcRegistry', () => ({ safeHandle: (channel: string, fn: (...args: any[]) => any) => h.handlers.set(channel, fn) }));
vi.mock('../../PromptAnswerReservation', () => ({ reservePromptAnswer: () => true }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: vi.fn(async () => ({ provider: 'claude-code', workspacePath: '/ws' })) },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { create: vi.fn(async () => undefined) },
}));
vi.mock('@nimbalyst/runtime/ai/server', () => ({ ProviderFactory: { getProvider: () => h.provider }, isAskUserQuestionProvider: () => false }));
vi.mock('../../../../mcp/tools/interactivePromptTranscript', () => ({ persistInteractivePromptToolResult: vi.fn() }));
vi.mock('../../pendingPromptPersistence', () => ({ setSessionPendingPrompt: vi.fn(async () => {}) }));
vi.mock('../../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));
vi.mock('../../../../database/PGLiteDatabaseWorker', () => ({ database: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock('../../CommitProposalExecution', () => ({ cancelCommitProposalOnce: vi.fn(), acceptsCommitProposalResponse: vi.fn() }));
vi.mock('../../../SessionCommitService', () => ({ SessionCommitService: {} }));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({ TranscriptMigrationRepository: { hasService: () => false } }));
vi.mock('../../../../mcp/tools/codexToolCallResolver', () => ({
  resolveRequestUserInputPromptTargets: (id: string) => ({ promptId: id, waiterPromptIds: [id] }),
}));
vi.mock('../../gitCommitProposalPromptUtils', () => ({ getGitCommitProposalResponseChannel: vi.fn(), resolveGitCommitProposalPromptId: vi.fn() }));
vi.mock('../../codexQuestionDelivery', () => ({ deliverCodexQuestionAnswer: vi.fn(), configureCodexQuestionDelivery: vi.fn() }));
vi.mock('../../../SyncManager', () => ({ getSyncProvider: () => null }));
vi.mock('../../../RepositoryManager', () => ({ getQueuedPromptsStore: () => ({}) }));

import { registerInteractivePromptHandlers } from '../registerInteractivePromptHandlers';

const RID = 'tool-session-1-1-abc';
const SESSION = 'session-1';

/** Send an answer through the registered desktop handler. */
const answer = (response: { decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always' | 'always-all' }) =>
  h.handlers.get('claude-code:answer-tool-permission')!({}, { requestId: RID, sessionId: SESSION, response });

const pendingReason = (reason: 'harness-ask' | undefined) => h.provider.getPendingPromptReason.mockReturnValue(reason);

beforeEach(() => {
  vi.clearAllMocks();
  h.handlers.clear();
  registerInteractivePromptHandlers({ sendMessageHandler: vi.fn(), driveQueuedPrompts: vi.fn(), publishQueueStateToSync: vi.fn() } as any);
});

describe('claude-code:answer-tool-permission', () => {
  it('a harness-ask answered always resolves as once; the record has scope once and respondedBy desktop', async () => {
    pendingReason('harness-ask');
    expect(await answer({ decision: 'allow', scope: 'always' })).toEqual({ success: true });
    // The provider writes the record from these arguments, so scope and respondedBy show here.
    expect(h.provider.getPendingPromptReason).toHaveBeenCalledWith(RID);
    expect(h.provider.resolveToolPermission).toHaveBeenCalledWith(
      RID, expect.objectContaining({ decision: 'allow', scope: 'once' }), SESSION, 'desktop',
    );
  });

  it('a normal prompt keeps always', async () => {
    pendingReason(undefined);
    await answer({ decision: 'allow', scope: 'always' });
    expect(h.provider.resolveToolPermission).toHaveBeenCalledWith(
      RID, expect.objectContaining({ scope: 'always' }), SESSION, 'desktop',
    );
  });
});
