// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PermissionDecision } from '@nimbalyst/runtime/ai/server/providers/ProviderPermissionMixin';

/**
 * Tests for the human "ask" prompt and the one-time allow that Codex and OpenCode use.
 *
 * The providers are fakes. The real Codex and OpenCode providers get
 * `getToolPermissionService` in later tasks; this test only needs its shape.
 * The prompt is a promise the test settles by hand, so each case controls the answer.
 */

const { getProvider, getSession } = vi.hoisted(() => ({
  getProvider: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock('@nimbalyst/runtime/ai/server', () => ({ ProviderFactory: { getProvider } }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: getSession },
}));

import {
  invalidateHarnessApprovals,
  requestHarnessApproval,
  recordOneTimeAllow,
  takeOneTimeAllow,
  harnessInputHash,
} from '../harnessOneTimeAllow';

const CALL = { tool: 'Bash', input: { command: 'rm -rf build' }, cwd: '/w' };
const ASK = { kind: 'ask' as const, ruleId: 'r1', reason: 'needs a human' };
const H = 'hash-1';

/** One fake permission service per provider type, so each test can read its calls. */
const services = new Map<string, { requestToolPermission: ReturnType<typeof vi.fn> }>();
let answer: (value: PermissionDecision) => void;
let pending = false;
let fakeProvider: { getToolPermissionService: () => { requestToolPermission: ReturnType<typeof vi.fn> } };

function service(providerType: string) {
  return services.get(providerType)!;
}

/** Let the session lookup and the prompt call finish. */
async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

async function approve() {
  requestHarnessApproval('s1', CALL, ASK);
  await flush();
  answer({ decision: 'allow', scope: 'once' });
  await flush();
}

async function deny() {
  requestHarnessApproval('s1', CALL, ASK);
  await flush();
  answer({ decision: 'deny', scope: 'once' });
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  // The allow store lives at module level, so empty it: one case's approval must not reach the next.
  for (const hash of [harnessInputHash(CALL), harnessInputHash({ ...CALL, input: { command: 'ls' } }), H]) {
    takeOneTimeAllow('s1', hash);
  }
  services.clear();
  pending = false;
  getSession.mockReset();
  getProvider.mockReset();
  getSession.mockImplementation(async () => ({
    id: 's1',
    provider: currentProvider,
    workspacePath: '/w',
  }));
  getProvider.mockImplementation((type: string) => {
    const requestToolPermission = vi.fn(
      () =>
        new Promise<PermissionDecision>((resolve) => {
          pending = true;
          answer = (value) => {
            pending = false;
            resolve(value);
          };
        }),
    );
    services.set(type, { requestToolPermission });
    fakeProvider = { getToolPermissionService: () => services.get(type)! };
    return fakeProvider;
  });
  currentProvider = 'openai-codex';
});

let currentProvider = 'openai-codex';

afterEach(() => {
  vi.useRealTimers();
});

describe('harnessOneTimeAllow', () => {
  it('drops approvals and late answers when a session changes its rules', async () => {
    recordOneTimeAllow('s1', H);
    requestHarnessApproval('s1', CALL, ASK);
    await flush();
    invalidateHarnessApprovals('s1');
    answer({ decision: 'allow', scope: 'once' });
    await flush();
    expect(takeOneTimeAllow('s1', H)).toBe(false);
    expect(takeOneTimeAllow('s1', harnessInputHash(CALL))).toBe(false);
    expect(harnessInputHash({ ...CALL, cwd: '/different' })).not.toBe(harnessInputHash(CALL));
  });
  it.each(['openai-codex', 'opencode'])('a %s ask calls requestToolPermission once with harness-ask', async (p) => {
    currentProvider = p;
    requestHarnessApproval('s1', CALL, ASK);
    await flush();
    expect(service(p).requestToolPermission).toHaveBeenCalledTimes(1);
    expect(service(p).requestToolPermission).toHaveBeenCalledWith(
      expect.objectContaining({ requiresUserDecision: 'harness-ask' }),
    );
  });

  it('the service is the one from getToolPermissionService() of the provider ProviderFactory returns', async () => {
    requestHarnessApproval('s1', CALL, ASK);
    await flush();
    expect(fakeProvider.getToolPermissionService().requestToolPermission).toHaveBeenCalledTimes(1);
  });

  it('requestHarnessApproval returns before the prompt is answered', async () => {
    expect(requestHarnessApproval('s1', CALL, ASK)).toBeUndefined();
    await flush();
    expect(pending).toBe(true);
  });

  it('after approval the identical call passes once', async () => {
    await approve();
    expect(takeOneTimeAllow('s1', harnessInputHash(CALL))).toBe(true);
  });

  it('a second identical call denies again', async () => {
    await approve();
    takeOneTimeAllow('s1', harnessInputHash(CALL));
    expect(takeOneTimeAllow('s1', harnessInputHash(CALL))).toBe(false);
  });

  it('the allow expires after 10 minutes', () => {
    recordOneTimeAllow('s1', H);
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(takeOneTimeAllow('s1', H)).toBe(false);
  });

  it('a call with a different input does not pass', async () => {
    await approve();
    expect(takeOneTimeAllow('s1', harnessInputHash({ ...CALL, input: { command: 'ls' } }))).toBe(false);
  });

  it('a prompt answered deny records no allow', async () => {
    await deny();
    expect(takeOneTimeAllow('s1', harnessInputHash(CALL))).toBe(false);
  });

  it('harnessInputHash ignores key order and depends on the tool name', () => {
    expect(harnessInputHash({ tool: 'Bash', input: { a: 1, b: 2 }, cwd: '/w' })).toBe(
      harnessInputHash({ tool: 'Bash', input: { b: 2, a: 1 }, cwd: '/w' }),
    );
    expect(harnessInputHash({ ...CALL, tool: 'Write' })).not.toBe(harnessInputHash(CALL));
  });
});
