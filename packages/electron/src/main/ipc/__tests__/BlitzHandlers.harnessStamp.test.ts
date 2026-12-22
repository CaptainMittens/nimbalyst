// @vitest-environment node
import { beforeAll, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, Function>(),
  gitCreateWorktree: vi.fn(),
  worktreeStoreCreate: vi.fn(async () => {}),
  repoCreate: vi.fn(async () => {}),
  stamp: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Function) => h.handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('electron-log/main', () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../../services/GitWorktreeService', () => ({
  WorkspaceHasNoCommitsError: class extends Error {},
  GitWorktreeService: class {
    async validateWorkspaceHasCommits() {}
    getExistingWorktreeDirectories() { return [] as string[]; }
    async getAllBranchNames() { return [] as string[]; }
    generateUniqueWorktreeName() { return 'brave-otter'; }
    async createWorktree() { h.gitCreateWorktree(); return { id: 'wt-1', name: 'brave-otter', path: '/tmp/wt' }; }
  },
}));
vi.mock('../../services/WorktreeStore', () => ({
  createWorktreeStore: () => ({ getAllNames: async () => [] as string[], create: h.worktreeStoreCreate }),
}));
vi.mock('../../database/initialize', () => ({ getDatabase: () => ({}) }));
vi.mock('../../services/RepositoryManager', () => ({ getQueuedPromptsStore: () => ({ create: vi.fn() }) }));
vi.mock('../../services/analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ sendEvent: vi.fn() }) } }));
vi.mock('../WorktreeHandlers', () => ({ archiveWorktree: vi.fn() }));
vi.mock('../../utils/store', () => ({ getWorkspaceHarnessDefaultPath: vi.fn(() => undefined) }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { create: h.repoCreate, get: vi.fn() },
}));
vi.mock('@nimbalyst/runtime/ai/server/harness', () => ({ stampHarnessMetadata: h.stamp }));

beforeAll(async () => {
  const { registerBlitzHandlers } = await import('../BlitzHandlers');
  registerBlitzHandlers();
}, 60_000);

it('makes no git worktree and no session row for an assignment whose harness stamp refuses', async () => {
  // The blitz row itself passes. Each worktree session (it has a parent) is refused.
  h.stamp.mockImplementation(async (payload: { parentSessionId?: string }) => {
    if (payload.parentSessionId) throw new Error('harness file is broken');
    return payload;
  });

  const result = await h.handlers.get('blitz:create')!({}, {
    workspacePath: '/p',
    prompt: 'do it',
    modelConfig: [{ provider: 'claude-code', model: 'claude-code:opus', count: 2 }],
  });

  expect(h.gitCreateWorktree).not.toHaveBeenCalled();
  expect(h.worktreeStoreCreate).not.toHaveBeenCalled();
  // Only the blitz row was created.
  expect(h.repoCreate).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(result)).toContain('harness file is broken');
});

it('titles each blitz session with the short label of its model, a full Claude id included', async () => {
  // Stop each child at the stamp, after the title is known, so no worktree is made.
  const titles: string[] = [];
  h.stamp.mockImplementation(async (payload: { parentSessionId?: string; title: string }) => {
    if (payload.parentSessionId) {
      titles.push(payload.title);
      throw new Error('stop after the title');
    }
    return payload;
  });

  await h.handlers.get('blitz:create')!({}, {
    workspacePath: '/p',
    prompt: 'do it',
    modelConfig: [
      { provider: 'claude-code', model: 'claude-code:claude-mythos-5-2', count: 1 },
      { provider: 'claude-code', model: 'claude-code:opus', count: 1 },
    ],
  });

  expect(titles).toEqual(['Mythos 5.2', 'Opus 5.5']);
});
