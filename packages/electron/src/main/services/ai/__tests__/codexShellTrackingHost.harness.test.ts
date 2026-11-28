// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/**
 * Tests the receiver inside the Electron main process: the order of the harness checks
 * and the answers it sends to the Codex hook script. The session store, the stop flag,
 * the one-time allow and the gate are fakes, so each case controls one part.
 */

const fixture = vi.hoisted(() => ({
  root: new URL('../../../../../', import.meta.url).pathname.replace(/\/$/, ''),
  callOrder: [] as string[],
  stopped: new Set<string>(),
  allows: new Set<string>(),
  stack: { layers: [{ source: 'session', path: '/w/a.harness', sha256: 'a', text: '' }] as unknown[] },
  gateDecision: { kind: 'no-decision' } as { kind: string; ruleId?: string; reason?: string },
}));

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('../../../utils/appPaths', () => ({ getPackageRoot: () => fixture.root }));
vi.mock('../../../utils/store', () => ({ getSettingsStorePaths: () => [] }));
vi.mock('@nimbalyst/runtime/storage/repositories/SessionFilesRepository', () => ({ SessionFilesRepository: { addFileLink: vi.fn() } }));
vi.mock('@nimbalyst/runtime/ai/server', () => ({ OpenAICodexProvider: { setShellTrackingHost: vi.fn() } }));
vi.mock('../../../file/WorkspaceEventBus', () => ({
  subscribe: async (_workspace: string, _id: string, callbacks: any) => callbacks.onHealthChanged({ state: 'watching' }),
  unsubscribe: vi.fn(), getSubscriberIds: (workspace: string) => ['shell-hooks:' + workspace], drainWorkspaceEvents: async () => {},
}));
vi.mock('../../../file/knownFileWrites', () => ({ contentFingerprint: () => 'fingerprint', isKnownFileWrite: () => false }));
vi.mock('../../../utils/fileFilters', () => ({ shouldExcludePath: () => true }));
vi.mock('../../WorkspaceFileAttributionPolicy', () => ({ workspaceFileAttributionPolicy: { getSessionIds: () => [] } }));
vi.mock('../../SessionEditQuota', () => ({ sessionEditQuota: { tryReserve: async () => true } }));
vi.mock('../../WorkspaceAttributionThrottle', () => ({ workspaceAttributionThrottle: { tryAcquire: () => true } }));
vi.mock('../../sessionFilesNotify', () => ({ notifySessionFilesUpdated: vi.fn() }));
vi.mock('../../../utils/logger', () => ({ logger: { main: { warn: vi.fn(), debug: vi.fn() } } }));
vi.mock('../ShellCheckoutBaseline', () => ({ prepareShellCheckoutBaseline: async () => undefined }));
vi.mock('../shellCoverageStore', () => ({ createShellCoverageStore: () => ({ load: async () => undefined, save: async () => {} }) }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: {} }));

vi.mock('../harnessStop', () => ({
  isHarnessStopped: (id: string) => {
    fixture.callOrder.push('stopped');
    return fixture.stopped.has(id);
  },
}));
vi.mock('../harnessOneTimeAllow', () => ({
  harnessInputHash: (call: { tool: string; input: unknown }) => JSON.stringify([call.tool, call.input]),
  takeOneTimeAllow: vi.fn((sessionId: string, hash: string) => {
    fixture.callOrder.push('allow');
    return fixture.allows.delete(`${sessionId}:${hash}`);
  }),
  recordOneTimeAllow: (sessionId: string, hash: string) => fixture.allows.add(`${sessionId}:${hash}`),
  requestHarnessApproval: vi.fn(),
}));
vi.mock('@nimbalyst/runtime/ai/server/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nimbalyst/runtime/ai/server/harness')>()),
  getSessionHarness: vi.fn(async () => {
    fixture.callOrder.push('stack');
    return fixture.stack;
  }),
}));

import { setHarnessGate } from '@nimbalyst/runtime/ai/server/harness';
import { prepareShellTracking, shellFileAttribution, shellTrackingCoverage } from '../codexShellTrackingHost';
import { harnessInputHash, recordOneTimeAllow, requestHarnessApproval, takeOneTimeAllow } from '../harnessOneTimeAllow';

const RM = { tool: 'Bash', input: { command: 'rm -rf build' }, cwd: '/w' };
const RM_BODY = { hook_event_name: 'PreToolUse', tool_use_id: 't1', tool_name: 'Bash', tool_input: RM.input, cwd: '/w' };
const ASK_BODY = { ...RM_BODY, tool_use_id: 't2' };
const hashOf = harnessInputHash;
const takeSpy = vi.mocked(takeOneTimeAllow);
const gateSpy = vi.fn();

let registration: Awaited<ReturnType<typeof prepareShellTracking>>;

/** Posts a body to the receiver and returns the parsed answer. */
async function post(body: unknown): Promise<{ decision: string; reason?: string }> {
  const response = await fetch(registration!.env.NIMBALYST_SHELL_HOOK_URL, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return response.json();
}

/** Posts a body to a session whose stack is empty. */
async function postEmpty(body: unknown) {
  fixture.stack = { layers: [] };
  return post(body);
}

beforeEach(async () => {
  fixture.callOrder.length = 0;
  fixture.stopped.clear();
  fixture.allows.clear();
  fixture.stack = { layers: [{ source: 'session', path: '/w/a.harness', sha256: 'a', text: '' }] };
  fixture.gateDecision = { kind: 'no-decision' };
  takeSpy.mockClear();
  vi.mocked(requestHarnessApproval).mockReset();
  gateSpy.mockReset();
  gateSpy.mockImplementation(async () => {
    fixture.callOrder.push('gate');
    return fixture.gateDecision;
  });
  setHarnessGate({ decide: gateSpy } as never);
  registration = await prepareShellTracking('s1', '/w', true);
});

afterEach(async () => {
  registration?.dispose();
  await shellFileAttribution.drain(['s1']);
  await shellTrackingCoverage.flush(['s1']);
  setHarnessGate(null);
});

const stop = (id: string) => fixture.stopped.add(id);

it('a stopped session gets deny and its one-time allow stays unused', async () => {
  stop('s1');
  recordOneTimeAllow('s1', hashOf(RM));
  expect(await post(RM_BODY)).toMatchObject({ decision: 'deny' });
  expect(takeSpy).not.toHaveBeenCalled();
});

it('the order is stopped, empty stack, one-time allow, gate', async () => {
  await post(RM_BODY);
  expect(fixture.callOrder).toEqual(['stopped', 'stack', 'allow', 'gate']);
});

it('an empty stack answers no-decision and spends no one-time allow', async () => {
  expect(await postEmpty(RM_BODY)).toEqual({ decision: 'no-decision' });
  expect(takeSpy).not.toHaveBeenCalled();
});

it('the returned env holds NIMBALYST_SESSION_ID equal to the session id', async () =>
  expect((await prepareShellTracking('s1', '/w', true))!.env.NIMBALYST_SESSION_ID).toBe('s1'));

it('harnessed true puts NIMBALYST_HARNESS=1 in the env', async () =>
  expect((await prepareShellTracking('s1', '/w', true))!.env.NIMBALYST_HARNESS).toBe('1'));

it('harnessed false leaves NIMBALYST_HARNESS out of the env', async () =>
  expect((await prepareShellTracking('s1', '/w', false))!.env).not.toHaveProperty('NIMBALYST_HARNESS'));

it('a PostToolUse POST answers no-decision, never calls the gate and never spends an allow', async () => {
  recordOneTimeAllow('s1', hashOf(RM));
  expect(await post({ ...RM_BODY, hook_event_name: 'PostToolUse' })).toEqual({ decision: 'no-decision' });
  expect(gateSpy).not.toHaveBeenCalled();
  expect(takeSpy).not.toHaveBeenCalled();
});

it('no gate set and a non-empty stack: a PreToolUse POST answers deny with harness:error in the reason', async () => {
  setHarnessGate(null);
  const r = await post(RM_BODY);
  expect(r.decision).toBe('deny');
  expect(r.reason).toContain('harness:error');
});

it('an ask answers deny with the waiting text at once: requestHarnessApproval returns void and the receiver never awaits it', async () => {
  fixture.gateDecision = { kind: 'ask', ruleId: 'r1', reason: 'needs a human' };
  vi.mocked(requestHarnessApproval).mockReturnValue(undefined);
  const t = Date.now();
  expect(await post(ASK_BODY)).toMatchObject({ decision: 'deny', reason: 'Waiting for a human. Try again after approval.' });
  expect(requestHarnessApproval).toHaveBeenCalledTimes(1);
  expect(Date.now() - t).toBeLessThan(3000);
});

it('the gate throws on a non-empty stack: the receiver answers deny with harness:error, not an HTTP error', async () => {
  gateSpy.mockRejectedValue(new Error('gate crashed'));
  const r = await post(RM_BODY);
  expect(r.decision).toBe('deny');
  expect(r.reason).toContain('harness:error');
});

it('Review Focus 4: a body that is not JSON, or has no tool_name, answers deny without a throw', async () => {
  for (const body of ['{not json', '{}', '{"hook_event_name":"PreToolUse"}']) expect((await post(body)).decision).toBe('deny');
});
