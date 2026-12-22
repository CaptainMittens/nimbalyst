// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/**
 * Tests the OpenCode harness host inside the Electron main process: the endpoint the plugin
 * calls, the order of the harness checks, and the refusal of a harnessed session on a server
 * without the plugin. The stop flag, the one-time allow, the stack and the session rows are
 * fakes, so each case controls one part. A real fetch reaches the real endpoint.
 */

const fixture = vi.hoisted(() => {
  const text = JSON.stringify({ harness: 'h', version: 1, rules: [] });
  return {
    stopped: new Set<string>(),
    allows: new Set<string>(),
    layer: { source: 'session', path: '/w/a.harness', sha256: 'a', text },
    emptySessions: new Set<string>(['s2']),
    unreadable: new Set<string>(),
    gateDecision: { kind: 'no-decision' } as { kind: string; ruleId?: string; reason?: string },
  };
});

vi.mock('../../../utils/logger', () => ({ logger: { main: { warn: vi.fn(), debug: vi.fn() } } }));
vi.mock('@nimbalyst/runtime/ai/server', () => ({ OpenCodeProvider: { setHarnessHost: vi.fn() } }));
vi.mock('../harnessProtectedPaths', () => ({ openCodePluginPath: () => '/r/opencode-harness-plugin.mjs' }));
vi.mock('../harnessStop', () => ({ isHarnessStopped: (id: string) => fixture.stopped.has(id) }));
vi.mock('../harnessOneTimeAllow', () => ({
  harnessInputHash: (call: { tool: string; input: unknown }) => JSON.stringify([call.tool, call.input]),
  takeOneTimeAllow: vi.fn((sessionId: string, hash: string) => fixture.allows.delete(`${sessionId}:${hash}`)),
  recordOneTimeAllow: (sessionId: string, hash: string) => fixture.allows.add(`${sessionId}:${hash}`),
  requestHarnessApproval: vi.fn(),
}));
vi.mock('@nimbalyst/runtime/ai/server/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nimbalyst/runtime/ai/server/harness')>()),
  getSessionHarness: vi.fn(async (id: string) => {
    if (fixture.unreadable.has(id)) throw new Error('store down');
    return { layers: fixture.emptySessions.has(id) ? [] : [fixture.layer] };
  }),
}));

import { HarnessGate, setHarnessGate } from '@nimbalyst/runtime/ai/server/harness';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { OpenCodeHarnessHostImpl } from '../openCodeHarnessHost';
import { harnessInputHash, recordOneTimeAllow, requestHarnessApproval, takeOneTimeAllow } from '../harnessOneTimeAllow';

const LS = { command: 'ls' };
const RM = { command: 'rm -rf b' };
const ASK_CMD = { command: 'curl example.org' };
const takeSpy = vi.mocked(takeOneTimeAllow);
const gateSpy = vi.fn();
/** The call as the host normalizes it, for the one-time allow hash. */
const hashOf = (args: unknown) => harnessInputHash({ tool: 'Bash', input: args, cwd: '/w' });

let host: OpenCodeHarnessHostImpl;
let getOpenCodeSession: ReturnType<typeof vi.fn<(id: string) => Promise<{ id: string; parentID?: string }>>>;

/** Posts a raw body to the endpoint and returns the status and the parsed answer. */
async function postBody(body: unknown) {
  const { endpointUrl, token } = host.getPluginLaunchConfig();
  const response = await fetch(`${endpointUrl}/${token}`, { method: 'POST', body: JSON.stringify(body) });
  return response.json() as Promise<{ decision: string; reason?: string; ruleId?: string }>;
}

/** Posts a tool call from an OpenCode session. */
const call = (tool: string, args: unknown, sessionID = 'ses_root') => postBody({ sessionID, tool, args });
/** Posts a tool call from the session whose stack is empty. */
const callEmpty = (tool: string, args: unknown) => call(tool, args, 'ses_root2');
/** Posts a tool call whose `args` field is whatever the case gives. */
const callRaw = (tool: string, args: unknown) => postBody({ sessionID: 'ses_root', tool, args });
/** Posts the load call of the plugin. */
const postLoad = (pid: number) => postBody({ kind: 'plugin-loaded', pid });
const stop = (id: string) => fixture.stopped.add(id);

/** Sets the real gate, so a case can check what the gate itself decides. */
function useRealGate() {
  setHarnessGate(new HarnessGate({
    getStack: async () => ({ layers: [fixture.layer] } as never),
    isStopped: () => false,
    onStackBroken: vi.fn(),
    getFixedProtectedPaths: () => [],
    getWorkspaceDefaultHarnessPath: async () => null,
    writeRow: async () => {},
  }));
}

beforeEach(async () => {
  fixture.stopped.clear();
  fixture.allows.clear();
  fixture.unreadable.clear();
  fixture.gateDecision = { kind: 'no-decision' };
  takeSpy.mockClear();
  vi.mocked(requestHarnessApproval).mockReset();
  gateSpy.mockReset();
  gateSpy.mockImplementation(async (input: { toolName: string; toolInput: { command?: string } }) => {
    if (input.toolInput?.command?.startsWith('rm')) return { kind: 'deny', ruleId: 'no-rm', reason: 'no rm' };
    if (input.toolInput?.command?.startsWith('curl')) return { kind: 'ask', ruleId: 'ask-curl', reason: 'a person must say' };
    return fixture.gateDecision;
  });
  setHarnessGate({ decide: gateSpy } as never);
  AISessionsRepository.setStore({ get: async (id: string) => ({ id, workspacePath: '/w' }) } as never);
  getOpenCodeSession = vi.fn<(id: string) => Promise<{ id: string; parentID?: string }>>(async (id) => (id === 'ses_child' ? { id, parentID: 'ses_root' } : { id }));
  host = new OpenCodeHarnessHostImpl({ getOpenCodeSession });
  await host.start();
  host.registerRootSession('s1', 'ses_root');
  host.registerRootSession('s2', 'ses_root2');
});

afterEach(() => {
  host.close();
  setHarnessGate(null);
  AISessionsRepository.clearStore();
});

it('assertPluginLoaded rejects for a harnessed session with no load call', async () =>
  await expect(host.assertPluginLoaded('s1', 111)).rejects.toThrow(/plugin/i));

it('assertPluginLoaded resolves when the load call posted the current server pid', async () => {
  await postLoad(111);
  await expect(host.assertPluginLoaded('s1', 111)).resolves.toBeUndefined();
});

it('assertPluginLoaded rejects when the only load record holds an older server pid (a stale load)', async () => {
  await postLoad(111);
  await expect(host.assertPluginLoaded('s1', 222)).rejects.toThrow(/plugin/i);
});

it('assertPluginLoaded resolves for a session with an empty stack', async () =>
  await expect(host.assertPluginLoaded('s2', 111)).resolves.toBeUndefined());

it('a tool id outside the table with no underscore (weird) gets deny harness:error', async () =>
  expect(await call('weird', {})).toMatchObject({ decision: 'deny', ruleId: 'harness:error' }));

it('on an empty stack execute gets no-decision', async () =>
  expect(await callEmpty('execute', { code: '1' })).toMatchObject({ decision: 'no-decision' }));

it('on a non-empty stack execute gets deny harness:error', async () =>
  expect(await call('execute', { code: '1' })).toMatchObject({ decision: 'deny', ruleId: 'harness:error' }));

it('an unknown child id is resolved through getOpenCodeSession once, then served from the cache', async () => {
  await call('bash', LS, 'ses_child');
  await call('bash', LS, 'ses_child');
  expect(getOpenCodeSession).toHaveBeenCalledTimes(1);
});

it('an unmapped sessionID gets deny harness:error', async () =>
  expect(await call('bash', LS, 'ses_unknown')).toMatchObject({ decision: 'deny', ruleId: 'harness:error' }));

it('a task subagent sessionID gets the root session stack', async () =>
  expect(await call('bash', RM, 'ses_child')).toMatchObject({ decision: 'deny', ruleId: 'no-rm' }));

it('a stopped session gets deny harness:stopped and its one-time allow stays unused', async () => {
  stop('s1');
  recordOneTimeAllow('s1', hashOf(RM));
  expect(await call('bash', RM)).toMatchObject({ ruleId: 'harness:stopped' });
  expect(takeSpy).not.toHaveBeenCalled();
});

it('a stopped root session denies a call that comes from its child sessionID with harness:stopped (the map runs before the stopped check)', async () => {
  stop('s1');
  expect(await call('bash', LS, 'ses_child')).toMatchObject({ ruleId: 'harness:stopped' });
});

it('no gate set and a non-empty stack: a call gets deny harness:error', async () => {
  setHarnessGate(null);
  expect(await call('bash', LS)).toMatchObject({ decision: 'deny', ruleId: 'harness:error' });
});

it('a one-time allow is taken before the gate', async () => {
  recordOneTimeAllow('s1', hashOf(RM));
  expect(await call('bash', RM)).toMatchObject({ decision: 'allow-once' });
  expect(gateSpy).not.toHaveBeenCalled();
});

it('nimbalyst-extension-dev_renderer_eval gets deny harness:protected', async () => {
  useRealGate();
  expect(await call('nimbalyst-extension-dev_renderer_eval', {})).toMatchObject({ ruleId: 'harness:protected' });
});

it('nimbalyst-extension-dev-kit_new_extension is not denied by that rule', async () => {
  useRealGate();
  expect(await call('nimbalyst-extension-dev-kit_new_extension', {})).not.toMatchObject({ ruleId: 'harness:protected' });
});

it('an ask answers the waiting text and calls requestHarnessApproval', async () => {
  expect(await call('bash', ASK_CMD)).toMatchObject({ decision: 'deny', reason: 'Waiting for a human. Try again after approval.' });
  expect(requestHarnessApproval).toHaveBeenCalledTimes(1);
});

it('an ask answers within 3,000 ms: requestHarnessApproval returns void and the endpoint never awaits it', async () => {
  vi.mocked(requestHarnessApproval).mockReturnValue(undefined);
  const t = Date.now();
  await call('bash', ASK_CMD);
  expect(Date.now() - t).toBeLessThan(3000);
});

it('Review Focus 4: a body with no args, or args that is not an object, answers deny without a throw', async () => {
  for (const a of [undefined, null, 42, 'x']) expect(await callRaw('bash', a)).toMatchObject({ decision: 'deny' });
});

/** Swaps in a host that knows only the registered roots given, so a case controls which roots have a harness. */
async function hostWithRoots(roots: Array<[string, string]>) {
  host.close();
  host = new OpenCodeHarnessHostImpl({ getOpenCodeSession });
  await host.start();
  for (const [sessionId, openCodeId] of roots) host.registerRootSession(sessionId, openCodeId);
}

it('an unmapped sessionID gets no-decision when no registered root session has a harness', async () => {
  await hostWithRoots([['s2', 'ses_root2']]);
  expect(await call('bash', LS, 'ses_unknown')).toMatchObject({ decision: 'no-decision' });
});

it('an unmapped sessionID still gets deny harness:error when a registered root session has a harness', async () => {
  await hostWithRoots([['s1', 'ses_root'], ['s2', 'ses_root2']]);
  expect(await call('bash', LS, 'ses_unknown')).toMatchObject({ decision: 'deny', ruleId: 'harness:error' });
});

it('a stack that cannot be read gets no-decision for a session never seen with a harness', async () => {
  fixture.unreadable.add('s1');
  expect(await call('bash', LS)).toMatchObject({ decision: 'no-decision' });
});

it('a stack that cannot be read gets deny harness:error for a session seen with a harness', async () => {
  expect(await call('bash', LS)).toMatchObject({ decision: 'no-decision' });
  fixture.unreadable.add('s1');
  expect(await call('bash', LS)).toMatchObject({ decision: 'deny', ruleId: 'harness:error' });
});

it('assertPluginLoaded resolves on a read error for a session never seen with a harness', async () => {
  fixture.unreadable.add('s1');
  await expect(host.assertPluginLoaded('s1', 111)).resolves.toBeUndefined();
});

it('assertPluginLoaded rejects on a read error for a session seen with a harness', async () => {
  await postLoad(111);
  await host.assertPluginLoaded('s1', 111);
  fixture.unreadable.add('s1');
  await expect(host.assertPluginLoaded('s1', 111)).rejects.toThrow(/could not be read/);
});

it('isPluginLoaded is true only for the server process that posted the load call', async () => {
  await postLoad(111);
  expect(host.isPluginLoaded(111)).toBe(true);
  expect(host.isPluginLoaded(222)).toBe(false);
  expect(host.isPluginLoaded(undefined)).toBe(false);
});

it('resolveRoot gives the chat of a root session and of its subagent, and null for a session it does not know', async () => {
  expect(await host.resolveRoot('ses_root')).toBe('s1');
  expect(await host.resolveRoot('ses_child')).toBe('s1');
  expect(await host.resolveRoot('ses_unknown')).toBeNull();
});
