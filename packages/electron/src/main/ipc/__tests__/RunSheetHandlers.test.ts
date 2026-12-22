// @vitest-environment node
import { mkdtemp, mkdir, writeFile, readFile, readdir, realpath, rename, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { RUN_SHEET_CHANNELS, RUN_SHEET_DIR, WORKFLOW_DRAFT_DIR } from '../../../shared/runSheet';
import { registerRunSheetHandlers } from '../RunSheetHandlers';
import { getRunSheetSession } from '../../services/runSheet/runSheetService';
import { dirtyEditorRegistry } from '../../services/DirtyEditorRegistry';
import { historyManager } from '../../HistoryManager';
import { parseRunSheet, readRunSheetWorkflow } from '@nimbalyst/runtime/core/runSheet';
import { planningContext } from '../../../shared/commandCenterHandoff';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { updateMetadata: vi.fn() },
}));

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

beforeEach(() => {
  vi.clearAllMocks();
});

it('joins a saved workflow without editing tasks and permits leaving even after the sheet disappears', async () => {
  registerRunSheetHandlers();
  const joinWorkflow = handlers.get(RUN_SHEET_CHANNELS.setMembership)!;
  const root = await mkdtemp(join(tmpdir(), 'workflow-join-'));
  const request = { workspacePath: '/project', sessionId: 'member', coordinatorSessionId: 'lead' };
  try {
    authorize.mockReturnValue('/project');
    vi.mocked(getRunSheetSession).mockImplementation(async id => id === 'elsewhere' ? null : {
      id, workspacePath: '/project', createdBySessionId: null, originalSpawnerSessionId: null,
      worktreeId: 'branch', worktreePath: root, isArchived: id === 'old',
    });
    await mkdir(join(root, RUN_SHEET_DIR), { recursive: true });
    const file = join(root, RUN_SHEET_DIR, 'lead.md');
    const sheet = '---\nrunSheet: {}\n---\n# Release\n\n```steps\nitems: [{id: publish, owner: this}]\n```\n';
    await writeFile(file, sheet);
    for (const change of [{ workspacePath: '/closed' }, { sessionId: 'old' }, { sessionId: 'elsewhere' },
      { coordinatorSessionId: 'elsewhere' }, { coordinatorSessionId: 'missing' }]) {
      expect(await joinWorkflow({}, { ...request, ...change })).toMatchObject({ success: false });
    }
    expect(AISessionsRepository.updateMetadata).not.toHaveBeenCalled();
    expect(await joinWorkflow({}, request)).toEqual({ success: true });
    expect(AISessionsRepository.updateMetadata).toHaveBeenCalledWith('member', {
      metadata: { workflowMembership: { coordinatorSessionId: 'lead', title: 'Release' } },
    });
    expect(await readFile(file, 'utf8')).toBe(sheet);
    await rename(file, file + '.bak');
    expect(await joinWorkflow({}, { ...request, coordinatorSessionId: null })).toEqual({ success: true });
    expect(AISessionsRepository.updateMetadata).toHaveBeenLastCalledWith('member', { metadata: { workflowMembership: null } });
  } finally {
    vi.mocked(getRunSheetSession).mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it('creates a Planning sheet only for local participants, preserves joins and never replaces an existing file', async () => {
  registerRunSheetHandlers();
  const create = handlers.get('run-sheet:create-workflow')!;
  const root = await mkdtemp(join(tmpdir(), 'workflow-create-'));
  try {
    authorize.mockReturnValue('/project');
    vi.mocked(getRunSheetSession).mockImplementation(async (id) =>
      id === 'missing'
        ? null
        : {
            id,
            workspacePath: '/project',
            worktreePath: root,
            createdBySessionId: null,
            originalSpawnerSessionId: null,
          },
    );
    const ids = ['build', 'audit', 'test', 'docs', 'ship'];
    const lane = (id: string) => ({ independent: id === 'docs', tasks: [id] });
    const request = {
      workspacePath: '/project',
      coordinatorSessionId: 'lead',
      title: 'Test workflow',
      layout: [[lane('build')], [lane('audit'), lane('test'), lane('docs')], [lane('ship')]],
      tasks: ids.map((id) => ({
        id,
        title: 'Task: ' + id + ' #1',
        sessionId: id === 'build' || id === 'ship' ? 'lead' : id,
      })),
    };
    const file = join(root, RUN_SHEET_DIR, 'lead.md');
    expect(await create({}, { ...request, workspacePath: '/closed' })).toMatchObject({ success: false });
    expect(await create({}, { ...request, coordinatorSessionId: '../escape' })).toMatchObject({ success: false });
    for (const sessionId of ['missing', 'lead']) {
      const tasks = request.tasks.map((t) => (t.id === 'audit' ? { ...t, sessionId } : t));
      expect(await create({}, { ...request, tasks })).toMatchObject({ success: false });
    }
    expect(await create({}, { ...request, title: 'One\n# Two' })).toMatchObject({ success: false });
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await create({}, request)).toMatchObject({ success: true });
    const content = await readFile(file, 'utf8');
    const doc = parseRunSheet(content);
    expect(doc.errors).toEqual([]);
    expect(doc.steps[0].items[0]).toMatchObject({ owner: 'this', title: 'Task: build #1' });
    expect(doc.steps[0].items[4].dependsOn).toEqual(['audit', 'test']);
    const context = planningContext(content);
    for (const { id: stepId, sessionId } of request.tasks) {
      expect(context({ coordinatorSessionId: 'lead', stepId }, sessionId)?.trigger?.canArm).toBe(true);
    }
    expect(await create({}, { ...request, title: 'Other' })).toMatchObject({ success: false });
    expect(await readFile(file, 'utf8')).toBe(content);
    await rename(join(root, RUN_SHEET_DIR), join(root, 'elsewhere'));
    await symlink(join(root, 'elsewhere'), join(root, RUN_SHEET_DIR));
    expect(await create({}, { ...request, coordinatorSessionId: 'audit' })).toMatchObject({ success: false });
    await expect(readFile(join(root, 'elsewhere', 'audit.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.mocked(getRunSheetSession).mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it('names the title problem when a workflow or task title would not survive saving', async () => {
  registerRunSheetHandlers();
  const create = handlers.get('run-sheet:create-workflow')!;
  const root = await mkdtemp(join(tmpdir(), 'workflow-titles-'));
  try {
    authorize.mockReturnValue('/project');
    vi.mocked(getRunSheetSession).mockImplementation(async (id) => ({
      id,
      workspacePath: '/project',
      worktreePath: root,
      createdBySessionId: null,
      originalSpawnerSessionId: null,
    }));
    const lane = (id: string) => ({ independent: false, tasks: [id] });
    const request = (title: string, first = 'Build') => ({
      workspacePath: '/project',
      coordinatorSessionId: 'lead',
      title,
      layout: [[lane('a')], [lane('b')]],
      tasks: [
        { id: 'a', title: first, sessionId: 'lead' },
        { id: 'b', title: 'Ship', sessionId: 'other' },
      ],
    });
    const file = join(root, RUN_SHEET_DIR, 'lead.md');
    for (const name of ['Release #', 'Release ##', '#']) {
      expect(await create({}, request(name))).toEqual({
        success: false,
        message: "The workflow name cannot end with ' #'. Remove the closing '#'.",
      });
    }
    for (const taskTitle of ['null', '~']) {
      expect(await create({}, request('Release', taskTitle))).toEqual({
        success: false,
        message: "A task title cannot be 'null' or '~'. Use a different title.",
      });
    }
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await create({}, request('Release#', 'Null results'))).toMatchObject({ success: true });
    const doc = parseRunSheet(await readFile(file, 'utf8'));
    expect([doc.title, doc.steps[0].items.map((item) => item.title)]).toEqual(['Release#', ['Null results', 'Ship']]);
  } finally {
    vi.mocked(getRunSheetSession).mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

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

it('saves, updates and starts a reusable workflow without touching notes, other files or a changed draft', async () => {
  registerRunSheetHandlers();
  const save = handlers.get(RUN_SHEET_CHANNELS.saveDraft)! as (event: unknown, request: unknown) => Promise<any>;
  const start = handlers.get(RUN_SHEET_CHANNELS.startDraft)!;
  const create = handlers.get(RUN_SHEET_CHANNELS.createWorkflow)!;
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-draft-')));
  const folder = join(root, WORKFLOW_DRAFT_DIR);
  try {
    authorize.mockReturnValue(root);
    vi.mocked(getRunSheetSession).mockImplementation(async (id) => ({
      id, workspacePath: root, worktreePath: null, createdBySessionId: null, originalSpawnerSessionId: null,
      isArchived: id === 'old',
    }));
    const lane = (id: string, independent = false) => ({ independent, tasks: [id] });
    const task = (id: string) => ({ id, title: 'Task ' + id, sessionId: '', mode: 'continue', note: '', automatic: false });
    const request = {
      workspacePath: root, title: 'Bug fix!',
      layout: [[lane('a')], [lane('b'), lane('c', true)]],
      tasks: [task('a'), { ...task('b'), mode: 'review', note: 'Check it', sessionId: 'chat' }, task('c')],
    };
    expect(await save({}, { ...request, workspacePath: '/closed' })).toMatchObject({ success: false });
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'bug-fix.md'), 'My own note');
    const first = await save({}, request);
    expect(first).toMatchObject({ success: true, draft: { file: 'bug-fix-2.md' } });
    expect(await readFile(join(folder, 'bug-fix.md'), 'utf8')).toBe('My own note');

    const file = join(folder, 'bug-fix-2.md');
    const noted = (await readFile(file, 'utf8')) + '\n## Handoffs\n\nKeep me.\n';
    await writeFile(file, noted);
    expect(await save({}, { ...request, draft: first.draft })).toMatchObject({ success: false });
    expect(await readFile(file, 'utf8')).toBe(noted);
    const second = await save({}, { ...request, title: 'Hotfix', draft: { file: 'bug-fix-2.md', markdown: noted } });
    expect(second).toMatchObject({ success: true, draft: { file: 'bug-fix-2.md' } });
    const text = await readFile(file, 'utf8');
    expect(text).toContain('Keep me.');
    expect(readRunSheetWorkflow(text)).toMatchObject({
      title: 'Hotfix', items: [{ id: 'a' }, { mode: 'review', note: 'Check it', owner: 'chat' }, { id: 'c' }],
    });
    expect((await readdir(folder)).sort()).toEqual(['bug-fix-2.md', 'bug-fix.md']);

    const begin = { workspacePath: root, sessionId: 'chat', file: 'bug-fix-2.md' };
    for (const change of [{ file: '../bug-fix-2.md' }, { file: 'bug-fix.md' }, { sessionId: 'old' }])
      expect(await start({}, { ...begin, ...change })).toMatchObject({ success: false });
    expect(await start({}, begin)).toEqual({ success: true });
    expect(await readFile(join(root, RUN_SHEET_DIR, 'chat.md'), 'utf8')).toBe(text);
    expect(await readFile(file, 'utf8')).toBe(text);
    expect(AISessionsRepository.updateMetadata).toHaveBeenLastCalledWith('chat', {
      metadata: { workflowMembership: { coordinatorSessionId: 'chat', title: 'Hotfix' } },
    });
    expect(await start({}, begin)).toMatchObject({ success: false, message: expect.stringContaining('already has') });

    const sheet = {
      workspacePath: root, coordinatorSessionId: 'lead', title: 'Hotfix', layout: request.layout,
      tasks: ['a', 'b', 'c'].map((id) => ({ id, title: 'Task ' + id, sessionId: id === 'a' ? 'lead' : 'chat', note: id === 'c' ? 'New note' : '' })),
      draft: second.draft,
    };
    expect(await create({}, { ...sheet, draft: first.draft })).toMatchObject({ success: false });
    expect(await create({}, sheet)).toEqual({ success: true });
    const created = await readFile(join(root, RUN_SHEET_DIR, 'lead.md'), 'utf8');
    expect(created).toContain('Keep me.');
    expect(readRunSheetWorkflow(created)?.items).toMatchObject([{ owner: 'this' }, { note: '' }, { note: 'New note' }]);
    const moved = await save({}, { ...request, title: 'Moved', template: text });
    expect(moved).toMatchObject({ success: true, draft: { file: 'moved.md', markdown: expect.stringContaining('Keep me.') } });
  } finally {
    vi.mocked(getRunSheetSession).mockReset();
    await rm(root, { recursive: true, force: true });
  }
});
