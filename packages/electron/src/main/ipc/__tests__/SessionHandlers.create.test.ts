// @vitest-environment node
import { EventEmitter } from 'node:events';
import { TranscriptRuntime } from '@nimbalyst/runtime/ai/server/transcript/TranscriptRuntime';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { beforeAll, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ handlers: new Map<string, Function>(), create: vi.fn(), get: vi.fn(), updateMetadata: vi.fn(), recordUsage: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', on: vi.fn(), getName: () => 'x', getVersion: () => '1' }, ipcMain: { handle: vi.fn(), on: vi.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: (k: string, f: Function) => h.handlers.set(k, f), safeOn: (k: string, f: Function) => h.handlers.set(k, f), removeHandler: vi.fn() }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { list: vi.fn(async () => [{ id: 'root' }]), create: h.create, get: h.get, updateMetadata: h.updateMetadata } }));

// Nothing asserted below depends on these modules; only analytics is called (after
// the row is written). Loaded for real, they put about 1,600 modules behind the
// import (26 s on a quiet machine), and under the full suite's load the import
// outran its hook timeout.
// Main-process services; the first two reach WindowManager and most of main.
vi.mock('../sessionPromptResponseHandler', () => ({ registerSessionPromptResponseHandler: vi.fn() }));
vi.mock('../../services/ai/remoteSessions', () => ({ remoteSessions: { get: vi.fn(), list: (_workspace: string, rows: unknown[]) => rows } }));
vi.mock('../../services/PGLiteSessionStore', () => ({ providerSessionAliases: vi.fn(), resolveProviderSessionId: vi.fn(), getSessionMessagesForSyncBatch: vi.fn() }));
vi.mock('../../services/analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ nextSessionOrdinal: () => 1, sendEvent: vi.fn() }) } }));
vi.mock('../../services/FeatureUsageService', () => ({ FEATURES: { SESSION_CREATED: 'session_created' }, FeatureUsageService: { getInstance: () => ({ recordUsage: h.recordUsage }) } }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock('../../utils/gitUncommittedFiles', () => ({ getCachedUncommittedFiles: vi.fn() }));
// The provider barrel loads every provider; the real SessionManager is light and stays.
vi.mock('@nimbalyst/runtime/ai/server', async () => ({ SessionManager: (await import('@nimbalyst/runtime/ai/server/SessionManager')).SessionManager, ProviderFactory: {} }));
vi.mock('@nimbalyst/runtime/ai/server/transcript', () => ({ TranscriptProjector: {} }));
// SessionHandlers takes its repositories from the `@nimbalyst/runtime` barrel, which
// also re-exports the editor and transcript UI. The barrel itself may not be mocked,
// so its heaviest UI sub-modules are; no main-process file imports them directly.
vi.mock('@nimbalyst/runtime/editor', () => ({}));
vi.mock('@nimbalyst/runtime/editors', () => ({}));
vi.mock('@nimbalyst/runtime/ui/AgentTranscript', () => ({}));
vi.mock('@nimbalyst/runtime/extensions', () => ({}));
vi.mock('@nimbalyst/runtime/plugins/TrackerPlugin', () => ({}));
vi.mock('@nimbalyst/runtime/plugins/TrackerLinkPlugin', () => ({}));
vi.mock('@nimbalyst/runtime/plugins/FrontmatterPlugin', () => ({}));
vi.mock('@nimbalyst/runtime/plugins/DocumentLinkPlugin', () => ({}));

import { getCachedUncommittedFiles } from '../../utils/gitUncommittedFiles';
import { registerSessionHandlers } from '../SessionHandlers';
import { resolveSenderRequestedWorkspace } from '../../window/windowState';
import { listProjectRunSheets } from '../../services/runSheet/runSheetService';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { setQueuePaused } from '../../services/ai/queuePause';

vi.mock('../../window/windowState', () => ({ resolveSenderRequestedWorkspace: vi.fn() }));
vi.mock('../../services/runSheet/runSheetService', () => ({ listProjectRunSheets: vi.fn() }));

const recap = vi.hoisted(() => ({ user: 'alice', files: new Map<string, unknown>() }));
vi.mock('../../services/StytchAuthService', () => ({
  getAuthState: () => ({ isAuthenticated: true, user: { user_id: recap.user } }),
}));
vi.mock('../../utils/privateSettingsStore', () => ({
  default: class {
    constructor(private options: {name: string}) {}
    get(key: string) { return recap.files.get(this.options.name + ':' + key); }
    set(key: string, value: unknown) { recap.files.set(this.options.name + ':' + key, value); }
  },
}));

// The import runs at collection, outside any timeout; registration takes milliseconds.
beforeAll(() => registerSessionHandlers());

it('isolates recap reviews by account and project and rejects stale or unauthorized saves', async () => {
  const call = (input = {}) => h.handlers.get('sessions:recap')!({}, {
    workspacePath:'/one',account:'alice',action:'read', ...input,
  });
  vi.mocked(resolveSenderRequestedWorkspace).mockImplementation((_event, path) => path ?? null);
  const entry = {id:'a', updatedAt:10, phase:'complete'};
  const save = {action:'mark',revision:0,entries:[entry,{id:'b',updatedAt:1}]};
  expect(await call()).toMatchObject({success:true,revision:0,entries:[]});
  expect(await call(save)).toMatchObject({success:true,revision:1,lastReviewedAt:expect.any(Number)});
  expect(await call(save)).toMatchObject({success:false});
  expect(await call({...save,revision:1,entries:[{...entry,updatedAt:20}]})).toMatchObject({success:true});
  expect(await call()).toMatchObject({entries:[{id:'a',updatedAt:20},{id:'b',updatedAt:1}]});
  expect(await call({workspacePath:'/two'})).toMatchObject({entries:[]});
  recap.user='bob';
  expect(await call()).toMatchObject({success:false});
  expect(await call({account:'bob'})).toMatchObject({entries:[]});
  recap.user='alice';
  vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue(null);
  expect(await call({...save,revision:2})).toMatchObject({success:false});
});

it('projects individual open requests only for eligible sessions in an authorized inbox', async () => {
  const list = h.handlers.get('sessions:list')!;
  const options = { includeRequests: true, includeUncommittedCounts: false };
  const pending = { id: 'local', provider: 'claude-code', hasPendingInteractivePrompt: true };
  const entries = [pending, { ...pending, id: 'remote', remoteHostDeviceId: 'other' },
    { ...pending, id: 'archived', isArchived: true }, { ...pending, id: 'folder', sessionType: 'workstream' },
    { ...pending, id: 'idle', hasPendingInteractivePrompt: false }];
  const question = (id: string, status = 'running') => ({
    type: 'tool_call', createdAt: new Date(3000),
    toolCall: { toolName: 'mcp__nimbalyst__AskUserQuestion', providerToolCallId: id, status,
      arguments: { questions: [{ question: 'Which layout?' }], unrelated: 'private payload' } },
  });
  const getViewMessages = vi.fn().mockResolvedValue([
    question('abandoned'), {type:'user_message'}, question('first'), question('first'),
    question('closed'), question('closed', 'completed'), question('second'),
  ]);
  const available = vi.spyOn(TranscriptMigrationRepository, 'hasService').mockReturnValue(true);
  const service = vi.spyOn(TranscriptMigrationRepository, 'getService').mockReturnValue({getViewMessages} as never);
  const sessions = vi.mocked(AISessionsRepository.list);
  try {
    vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue(null);
    expect((await list({}, '/project', options)).success).toBe(false);
    vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue('/project');
    sessions.mockResolvedValueOnce(entries as never);
    const board = await list({}, '/project', options);
    expect(getViewMessages).toHaveBeenCalledTimes(1);
    expect(getViewMessages).toHaveBeenCalledWith('local', 'claude-code');
    const requests = board.sessions[0].requests;
    expect(requests).toHaveLength(2);
    expect(requests[0].summary).toContain('Which layout?');
    expect(requests[0].key).not.toBe(requests[1].key);
    expect(JSON.stringify(requests)).not.toContain('private payload');
    sessions.mockResolvedValueOnce(entries as never);
    expect((await list({}, '/project', {includeUncommittedCounts:false})).sessions[0].requests).toBeUndefined();
    expect(getViewMessages).toHaveBeenCalledTimes(1);
    sessions.mockResolvedValueOnce(entries as never);
    getViewMessages.mockRejectedValueOnce(new Error('unavailable'));
    const fallback = await list({}, '/project', options);
    expect(fallback.sessions[0]).toMatchObject({hasPendingInteractivePrompt:true});
    expect(fallback.sessions[0].requests).toBeUndefined();
    sessions.mockResolvedValueOnce(entries as never);
    getViewMessages.mockImplementationOnce(async () => {
      vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue(null);
      return [question('private')];
    });
    expect(await list({}, '/project', options)).toMatchObject({success:false,sessions:[]});
  } finally {
    available.mockRestore();
    service.mockRestore();
  }
});

it('scopes queue controls to the requesting board and omits them from navigation', async () => {
  const list = h.handlers.get('sessions:list')!;
  const options = {includeControls:true, includeUncommittedCounts:false};
  vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue(null);
  expect(await list({}, '/closed', options)).toMatchObject({success:false});
  vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue('/project');
  const entries = [{id:'root',provider:'claude-code'},{id:'group',provider:'claude-code',sessionType:'workstream'}];
  vi.mocked(AISessionsRepository.list).mockResolvedValueOnce(entries as never).mockResolvedValueOnce(entries as never);
  setQueuePaused('root',true);
  try {
    const board = await list({},'/project',options);
    expect(board.sessions[0].controls).toMatchObject({queuePaused:true,canRedirect:false});
    expect(board.sessions[1].controls).toBeUndefined();
    const navigation = await list({},'/project',{includeUncommittedCounts:false});
    expect(navigation.sessions[0].controls).toBeUndefined();
  } finally {setQueuePaused('root',false);}
});

it('rejects a daily usage read outside the window even without run sheets', async () => {
  vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue(null);
  const result = await h.handlers.get('sessions:list')!({}, '/closed', { includeDailyUsage: true, includeUncommittedCounts: false });
  expect(result).toMatchObject({ success: false, sessions: [] });
});

it('loads run sheets only for a project open in the requesting window', async () => {
  const list = h.handlers.get('sessions:list')!;
  const options = { includeRunSheets: true, includeUncommittedCounts: false };
  vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue(null);
  expect(await list({}, '/elsewhere', options)).toMatchObject({ success: false });
  expect(listProjectRunSheets).not.toHaveBeenCalled();
  vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue('/project');
  vi.mocked(listProjectRunSheets).mockResolvedValue({ sheets: [], incomplete: false });
  expect(await list({}, '/project', options)).toMatchObject({ success: true, runSheets: { sheets: [] } });
  expect(listProjectRunSheets).toHaveBeenCalledOnce();
  vi.mocked(listProjectRunSheets).mockImplementationOnce(async () => {
    vi.mocked(resolveSenderRequestedWorkspace).mockReturnValue(null);
    return { sheets: [], incomplete: false };
  });
  expect(await list({}, '/project', options)).toMatchObject({ success: false, sessions: [] });
});

it.each(['destroyed', 'render-process-gone', 'did-navigate', 'explicit release'])('releases only that window’s transcript holds on %s', async event => {
  const update = h.handlers.get('transcript:set-held');
  expect(update).toBeTypeOf('function');
  const runtime = new TranscriptRuntime({ getMessages: async () => [] }, { cacheCap: 1 });
  TranscriptMigrationRepository.setService(runtime);
  const first = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const second = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  try {
    update!({ sender: first }, '/ws', 'a', true);
    update!({ sender: first }, '/ws', 'a', true);
    update!({ sender: first }, '/ws', 'b', true);
    update!({ sender: second }, '/ws', 'b', true);
    await runtime.getCanonicalEvents('a', 'claude-code');
    await runtime.getCanonicalEvents('b', 'claude-code');
    expect(await runtime.needsTransformation('a')).toBe(false);
    expect(await runtime.needsTransformation('b')).toBe(false);
    first.emit('did-navigate-in-page');
    expect(await runtime.needsTransformation('a')).toBe(false);
    if (event === 'explicit release') {
      update!({ sender: first }, '/ws', 'a', false);
      update!({ sender: first }, '/ws', 'b', false);
    } else {
      first.emit(event);
    }
    expect(await runtime.needsTransformation('a')).toBe(true);
    await runtime.getCanonicalEvents('c', 'claude-code');
    expect(await runtime.needsTransformation('b')).toBe(false);
    update!({ sender: second }, '/ws', 'b', false);
    await runtime.getCanonicalEvents('c', 'claude-code');
    expect(await runtime.needsTransformation('b')).toBe(true);
    if (event === 'did-navigate') {
      update!({ sender: first }, '/ws', 'c', true);
      await runtime.getCanonicalEvents('d', 'claude-code');
      expect(await runtime.needsTransformation('c')).toBe(false);
      first.emit('did-navigate');
      await runtime.getCanonicalEvents('d', 'claude-code');
      expect(await runtime.needsTransformation('c')).toBe(true);
    }
  } finally {
    first.emit('destroyed');
    second.emit('destroyed');
    TranscriptMigrationRepository.clearService();
  }
});

it('serves navigation lists while a count-bearing request for the same workspace waits on Git', async () => {
  let release!: (files: Set<string>) => void;
  vi.mocked(getCachedUncommittedFiles).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const list = h.handlers.get('sessions:list')!;
  const counted = list({}, '/project');
  await vi.waitFor(() => expect(getCachedUncommittedFiles).toHaveBeenCalledTimes(1));
  try {
    const options = { includeUncommittedCounts: false };
    expect(await list({}, '/project', options)).toMatchObject({ success: true, sessions: [{ id: 'root' }] });
    expect(await h.handlers.get('sessions:list-children')!({}, 'root', '/project', options))
      .toMatchObject({ success: true, children: [] });
    expect(getCachedUncommittedFiles).toHaveBeenCalledTimes(1);
  } finally {
    release(new Set());
  }
  expect(await counted).toMatchObject({ success: true });
});

it('creates a workstream container row and never lets the renderer type any other session', async () => {
  const create = (session: Record<string, unknown>) =>
    h.handlers.get('sessions:create')!({}, { session: { provider: 'claude-code', ...session }, workspaceId: '/p' });
  await create({ id: 'ws', sessionType: 'workstream', metadata: { userWorkstream: true } });
  await create({ id: 'other', sessionType: 'blitz' });
  expect(h.create.mock.calls[0][0]).toMatchObject({ id: 'ws', sessionType: 'workstream', metadata: { userWorkstream: true } });
  expect(h.create.mock.calls[1][0].sessionType).toBeUndefined();
});

it('counts a created session toward the usage total that tips read, but not a workstream container', async () => {
  // Tips gate on this count. It used to be recorded only by the retired
  // `ai:createSession` path, so it stayed near zero and those tips never showed.
  h.recordUsage.mockClear();
  const create = (session: Record<string, unknown>) =>
    h.handlers.get('sessions:create')!({}, { session: { provider: 'claude-code', ...session }, workspaceId: '/p' });
  await create({ id: 'counted' });
  await create({ id: 'container', sessionType: 'workstream', metadata: { userWorkstream: true } });
  expect(h.recordUsage.mock.calls).toEqual([['session_created']]);

  // A session added under another one is a session too.
  h.get.mockImplementation(async (id: string) => (id === 'counted' ? { id, workspacePath: '/p', provider: 'claude-code' } : null));
  expect(await h.handlers.get('sessions:create-child')!({}, { parentSessionId: 'counted', workspacePath: '/p' }))
    .toMatchObject({ success: true });
  expect(h.recordUsage).toHaveBeenCalledTimes(2);
});

it('moves a session without naming its new parent as manager; only an undo restores a manager', async () => {
  const rows: Record<string, any> = {
    s: { id: 's', workspacePath: '/p', parentSessionId: null, createdBySessionId: 'spawner' },
    ws: { id: 'ws', workspacePath: '/p', sessionType: 'workstream' },
    spawner: { id: 'spawner', workspacePath: '/p' },
  };
  h.get.mockImplementation(async (id: string) => rows[id] ?? null);
  const setParent = h.handlers.get('sessions:set-parent')!;
  expect(await setParent({}, { sessionId: 's', newParentId: 'ws', workspacePath: '/p' })).toMatchObject({ success: true });
  // Absent, so the store keeps or drops the existing manager by the move rule.
  expect(h.updateMetadata.mock.calls[0][1]).not.toHaveProperty('createdBySessionId');
  expect(h.updateMetadata.mock.calls[0][1]).toMatchObject({ parentSessionId: 'ws' });
  await setParent({}, { sessionId: 's', newParentId: null, workspacePath: '/p', restoreManagerId: 'spawner' });
  expect(h.updateMetadata.mock.calls[1][1]).toMatchObject({ parentSessionId: null, createdBySessionId: 'spawner' });
});
