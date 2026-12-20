// @vitest-environment node
import { mkdtemp, mkdir, writeFile, readFile, rename, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { RUN_SHEET_CHANNELS, RUN_SHEET_DIR } from '../../../shared/runSheet';
import { registerRunSheetHandlers } from '../RunSheetHandlers';
import { getRunSheetSession } from '../../services/runSheet/runSheetService';
import { dirtyEditorRegistry } from '../../services/DirtyEditorRegistry';
import { historyManager } from '../../HistoryManager';

const { handlers, authorize, resolve } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, request: unknown) => Promise<unknown>>(),
  authorize: vi.fn(),
  resolve: vi.fn(),
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, callback: any) => handlers.set(name, callback),
}));
vi.mock('../../window/windowState', () => ({
  resolveSenderRequestedWorkspace: authorize,
  listWindowsWithProject: () => [],
}));
vi.mock('../../services/runSheet/runSheetService', () => ({
  resolveRunSheet: resolve,
  getRunSheetSession: vi.fn(),
}));
vi.mock('../../HistoryManager', () => ({ historyManager: { createSnapshot: vi.fn() } }));
vi.mock('../../services/DirtyEditorRegistry', () => ({ dirtyEditorRegistry: { isDirty: vi.fn(() => false) } }));

it('saves one stage in its owning worktree with history and refuses revoked, dirty and stale moves', async () => {
  registerRunSheetHandlers();
  const handler = handlers.get(RUN_SHEET_CHANNELS.moveStep)!;
  const root = await mkdtemp(join(tmpdir(), 'task-move-'));
  try {
    const file = join(root, RUN_SHEET_DIR, 'lead.md');
    await mkdir(join(root, RUN_SHEET_DIR), { recursive: true });
    const markdown = [
      '---',
      'runSheet: {}',
      '---',
      '```steps',
      'stages: [started, done]',
      'items:',
      '  - {id: first, stage: started}',
      '  - {id: second}',
      '```',
    ].join('\n');
    await writeFile(file, markdown);
    const request = {
      workspacePath: '/project',
      coordinatorSessionId: 'lead',
      stepId: 'first',
      stage: 'done',
      expected: markdown,
    };
    vi.mocked(getRunSheetSession).mockResolvedValue({
      id: 'lead',
      workspacePath: '/project',
      worktreePath: root,
      createdBySessionId: null,
      originalSpawnerSessionId: null,
    });
    authorize.mockReturnValueOnce(null).mockReturnValue('/project');
    await expect(handler({}, request)).resolves.toMatchObject({ success: false });
    vi.mocked(dirtyEditorRegistry.isDirty).mockReturnValueOnce(true);
    await expect(handler({}, request)).resolves.toMatchObject({ success: false });
    expect(await readFile(file, 'utf8')).toBe(markdown);
    await expect(handler({}, request)).resolves.toMatchObject({ success: true });
    expect(historyManager.createSnapshot).toHaveBeenCalledTimes(2);
    await expect(handler({}, { ...request, stepId: 'second' })).resolves.toMatchObject({ success: false });
    expect(await readFile(file, 'utf8')).toBe(markdown.replace('stage: started', 'stage: done'));
    const target = join(root, 'different.md');
    await rename(file, target);
    await symlink(target, file);
    await expect(
      handler({}, { ...request, stage: 'started', expected: await readFile(target, 'utf8') }),
    ).resolves.toMatchObject({ success: false });
    expect(await readFile(target, 'utf8')).toBe(markdown.replace('stage: started', 'stage: done'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('validates every assignment within the authorized project before changing the plan', async () => {
  registerRunSheetHandlers();
  const handler = handlers.get(RUN_SHEET_CHANNELS.assignStep)!;
  const root = await mkdtemp(join(tmpdir(), 'task-assign-'));
  try {
    const file = join(root, RUN_SHEET_DIR, 'lead.md');
    await mkdir(join(root, RUN_SHEET_DIR), { recursive: true });
    const expected = [
      '---',
      'runSheet: {}',
      '---',
      '```steps',
      'stages: [done]',
      'items: [{id: first, owner: this}]',
      '```',
    ].join('\n');
    await writeFile(file, expected);
    authorize.mockReturnValue(root);
    vi.mocked(getRunSheetSession).mockImplementation(async (id, path) =>
      path !== root || id === 'elsewhere'
        ? null
        : {
            id,
            workspacePath: root,
            createdBySessionId: null,
            originalSpawnerSessionId: null,
            worktreePath: null,
            isArchived: id === 'old',
            sessionType: id === 'folder' ? 'workstream' : 'session',
          },
    );
    const request = {
      workspacePath: root,
      coordinatorSessionId: 'lead',
      stepId: 'first',
      expected,
      sessionIds: ['lead', 'qa'],
    };
    for (const id of ['elsewhere', 'old', 'folder', 'lead']) {
      await expect(handler({}, { ...request, sessionIds: ['lead', id] })).resolves.toMatchObject({
        success: false,
      });
    }
    vi.mocked(dirtyEditorRegistry.isDirty).mockReturnValueOnce(true);
    await expect(handler({}, request)).resolves.toMatchObject({ success: false });
    expect(await readFile(file, 'utf8')).toBe(expected);
    await expect(handler({}, request)).resolves.toEqual({ success: true });
    expect(await readFile(file, 'utf8')).toBe(
      expected.replace('owner: this', 'owner: this, collaborators: ["qa"]'),
    );
    await expect(handler({}, { ...request, sessionIds: ['lead'] })).resolves.toMatchObject({ success: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('requires the sending window and a current log reference in the resolved coordinator sheet', async () => {
  registerRunSheetHandlers();
  const handler = handlers.get(RUN_SHEET_CHANNELS.checkLog)!;
  const root = await mkdtemp(join(tmpdir(), 'check-handler-'));
  try {
    const filePath = join(root, RUN_SHEET_DIR, 'lead.md');
    await mkdir(join(root, RUN_SHEET_DIR), { recursive: true });
    const sheet = [
      '---',
      'runSheet: {}',
      '---',
      '```ship',
      'repos:',
      '  - repo: api',
      '    gate: {result: red, log: api.log}',
      '```',
    ].join('\n');
    await writeFile(filePath, sheet);
    await writeFile(join(root, 'api.log'), 'test output');
    const request = { workspacePath: '/one', sessionId: 'child', log: 'api.log' };
    authorize.mockReturnValueOnce(null).mockReturnValue('/one');
    resolve.mockResolvedValue({ filePath, coordinatorSessionId: 'lead' });
    await expect(handler({}, request)).resolves.toBeNull();
    expect(resolve).not.toHaveBeenCalled();
    await expect(handler({}, request)).resolves.toEqual({ text: 'test output', truncated: false });
    expect(resolve).toHaveBeenCalledWith('child', '/one');
    await writeFile(filePath, sheet.replace('api.log', 'replaced.log'));
    await expect(handler({}, request)).resolves.toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
