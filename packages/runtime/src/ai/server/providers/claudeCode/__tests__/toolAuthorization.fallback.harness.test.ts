// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { handleToolPermissionFallback } from '../toolAuthorization';

const deps = () => ({
  permissions: { sessionApprovedPatterns: new Set<string>(), pendingToolPermissions: new Map() },
  logSecurity: vi.fn(),
  logAgentMessage: vi.fn(async () => {}),
  emit: vi.fn(),
  pollForPermissionResponse: vi.fn(async () => {}),
  logError: vi.fn(),
});

const FALLBACK_ARGS = () => ({
  deps: deps(),
  params: {
    toolName: 'Bash',
    input: { command: 'npm test' },
    options: { signal: new AbortController().signal },
    sessionId: 'session-1',
    workspacePath: '/fixture',
  },
});

describe('handleToolPermissionFallback in a harnessed session', () => {
  it('in a harnessed session the fallback path denies with rule id harness:error', async () => {
    const { deps: d, params } = FALLBACK_ARGS();
    const r = await handleToolPermissionFallback(d, { ...params, harnessed: true });
    expect(r).toMatchObject({ behavior: 'deny' });
    expect(r.message).toContain('harness:error');
    // The fallback poller never starts and no prompt opens.
    expect(d.pollForPermissionResponse).not.toHaveBeenCalled();
    expect(d.permissions.pendingToolPermissions.size).toBe(0);
    expect(d.emit).not.toHaveBeenCalled();
  });
});
