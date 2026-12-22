// @vitest-environment node
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { create: vi.fn(), get: vi.fn() },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { create: vi.fn() },
}));
vi.mock('@nimbalyst/runtime/ai/server/harness', () => ({
  stampHarnessMetadata: vi.fn(async (payload: unknown) => payload),
}));

const getAllWindows = vi.hoisted(() => vi.fn((): unknown[] => []));
vi.mock('electron', async importOriginal => ({
  ...await importOriginal<typeof import('electron')>(),
  app: (await import('../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows },
}));
vi.mock('../../window/WindowManager', async importOriginal => ({
  ...await importOriginal<typeof import('../../window/WindowManager')>(),
  findWindowByWorkspace: vi.fn(() => null),
}));

import { findWindowByWorkspace } from '../../window/WindowManager';
import { createSharedMcpServer } from '../../mcp/httpServer';
import { getSuperLoopProgressToolSchemas, wasProgressToolCalled } from '../../mcp/tools/superLoopProgressTool';
import { getSuperLoopService } from '../SuperLoopService';

const TOOL = 'super_loop_progress_update';
const PROGRESS = {
  phase: 'building',
  status: 'running',
  completionSignal: false,
  learnings: [{ iteration: 1, summary: 'Wrote the plan', filesChanged: ['plan.md'] }],
  blockers: [],
  currentIteration: 1,
};

/** Connect to the core endpoint as the agent of this session does. */
async function asAgent<T>(sessionId: string, run: (client: Client) => Promise<T>): Promise<T> {
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  const server = createSharedMcpServer('/project', sessionId, { kind: 'firstParty', configKey: 'nimbalyst' });
  const client = new Client({ name: 'agent', version: '1' });
  await server.connect(serverWire);
  await client.connect(clientWire);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const findTool = (sessionId: string) =>
  asAgent(sessionId, async client => (await client.listTools()).tools.find(({ name }) => name === TOOL));

let worktreePath: string;
let service: any;
beforeEach(async () => {
  worktreePath = await mkdtemp(join(tmpdir(), 'super-loop-'));
  await mkdir(join(worktreePath, '.superloop'));
  service = getSuperLoopService();
  vi.spyOn(service, 'ensureStores').mockResolvedValue({
    superLoopStore: {
      incrementIteration: async () => 1,
      createIteration: async () => {},
      updateIterationStatus: async () => {},
    },
  });
  vi.spyOn(service, 'emitEvent').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(worktreePath, { recursive: true, force: true });
});

const runIteration = (): Promise<void> => service.runIteration('loop-1', {
  loop: { worktreeId: 'wt-1' }, worktreePath, workspaceId: '/project',
});

it('gives the progress tool to the session of an iteration only, and saves what the agent reports', async () => {
  const prompted = new Promise<string>(resolve => {
    vi.spyOn(service, 'emitIterationPrompt').mockImplementation((_loop: any, sessionId: any) => {
      // The agent can list its tools from here on, so the session must have the tool already.
      expect(getSuperLoopProgressToolSchemas(sessionId)).toHaveLength(1);
      resolve(sessionId);
    });
  });

  const waiting = vi.spyOn(service, 'waitForSessionComplete');

  const iteration = runIteration();
  const sessionId = await prompted;

  // Eager: the prompt orders the agent to call it, so it must not hide behind tool search.
  expect((await findTool(sessionId))?._meta).toEqual({ 'anthropic/alwaysLoad': true });
  expect(await findTool('ordinary-session')).toBeUndefined();

  expect(wasProgressToolCalled(sessionId)).toBe(false);
  const refused = await asAgent(sessionId, client => client.callTool({ name: TOOL, arguments: { ...PROGRESS, status: 'done' } }));
  expect(refused.isError).toBe(true);
  const saved = await asAgent(sessionId, client => client.callTool({ name: TOOL, arguments: PROGRESS }));
  expect(saved.isError).toBe(false);
  expect(wasProgressToolCalled(sessionId)).toBe(true);
  expect(JSON.parse(await readFile(join(worktreePath, '.superloop', 'progress.json'), 'utf-8'))).toEqual(PROGRESS);

  await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
  service.notifySessionComplete(sessionId, true);
  await iteration;
  expect(await findTool(sessionId)).toBeUndefined();
  const late = await asAgent(sessionId, client => client.callTool({ name: TOOL, arguments: PROGRESS }));
  expect(late.isError).toBe(true);
});

it('takes the tool away when the iteration fails before its agent finishes', async () => {
  let sessionId = '';
  vi.spyOn(service, 'emitIterationPrompt').mockImplementation((_loop: any, id: any) => { sessionId = id; });
  vi.spyOn(service, 'injectProgressSnapshot').mockRejectedValue(new Error('database is closed'));

  await expect(runIteration()).rejects.toThrow('database is closed');

  expect(getSuperLoopProgressToolSchemas(sessionId)).toEqual([]);
});

it('sends the prompt to the window of the project, and to the focused window when the project has none', () => {
  const window = (id: number, focused: boolean) =>
    ({ id, isDestroyed: () => false, isFocused: () => focused, webContents: { send: vi.fn() } });
  const project = window(1, false);
  const focused = window(2, true);
  getAllWindows.mockReturnValue([project, focused]);
  const emit = () => service.emitIterationPrompt('loop-1', 'session-1', 'Do the task', '/worktree', '/project');

  vi.mocked(findWindowByWorkspace).mockImplementation(path => (path === '/project' ? project as any : null));
  emit();
  expect(project.webContents.send).toHaveBeenCalledWith('super-loop:iteration-prompt', expect.objectContaining({ prompt: 'Do the task' }));
  expect(focused.webContents.send).not.toHaveBeenCalled();

  vi.mocked(findWindowByWorkspace).mockReturnValue(null);
  emit();
  expect(focused.webContents.send).toHaveBeenCalledTimes(1);
});
