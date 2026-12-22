// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  loop: { id: 'loop-1', status: 'pending' as string },
  startLoop: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: {} }));
vi.mock('electron-log/main', () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => any) => mocks.handlers.set(channel, handler),
  safeOn: vi.fn(),
}));
vi.mock('../../services/SuperLoopService', () => ({
  getSuperLoopService: () => ({
    createLoop: async () => ({ ...mocks.loop }),
    startLoop: mocks.startLoop,
    getLoop: async () => ({ ...mocks.loop }),
  }),
}));
vi.mock('../../services/GitWorktreeService', () => ({
  GitWorktreeService: class {
    getExistingWorktreeDirectories = () => [];
    getAllBranchNames = async () => [];
    generateUniqueWorktreeName = () => 'tree';
    createWorktree = async () => ({ id: 'tree-1', path: '/tree' });
  },
}));
vi.mock('../../services/WorktreeStore', () => ({
  createWorktreeStore: () => ({ getAllNames: async () => [], create: async () => {} }),
}));
vi.mock('../../database/initialize', () => ({ getDatabase: () => ({}) }));
vi.mock('../../mcp/tools/superLoopProgressTool', () => ({
  wasProgressToolCalled: vi.fn(),
  clearProgressToolCall: vi.fn(),
}));

import { registerSuperLoopHandlers } from '../SuperLoopHandlers';

/** Calls the create handler as the "Create & Start" button does. */
const create = () => mocks.handlers.get('super-loop:create')!({}, '/project', 'a task');

describe('super-loop:create', () => {
  beforeEach(() => {
    mocks.loop.status = 'pending';
    mocks.startLoop.mockReset();
    registerSuperLoopHandlers();
  });

  it('answers with the loop as it is after the start', async () => {
    mocks.startLoop.mockImplementation(async () => { mocks.loop.status = 'running'; });

    expect((await create()).loop).toEqual({ id: 'loop-1', status: 'running' });
  });

  it('answers with the created loop and the error when the start fails', async () => {
    mocks.startLoop.mockRejectedValue(new Error('no window'));

    expect(await create()).toMatchObject({
      success: true,
      loop: { id: 'loop-1', status: 'pending' },
      startError: 'no window',
    });
  });
});
