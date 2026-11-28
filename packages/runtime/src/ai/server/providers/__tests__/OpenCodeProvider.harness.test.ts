// @vitest-environment node
/**
 * The OpenCode provider and the harness: the two public prompt methods, and the three launch
 * values that load the harness plugin into the OpenCode server.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeProvider } from '../OpenCodeProvider';
import type { OpenCodeHarnessHost } from '../../harness/openCodeHarnessHostTypes';

const RID = 'harness-request';

/** Builds a fake permission service whose pending prompts live in a map. */
function makeService() {
  const pending = new Map<string, string | undefined>();
  return { pending, getPendingReason: vi.fn((requestId: string) => pending.get(requestId)) };
}

/** Puts a pending prompt with a reason into the fake service. */
function startPending(service: ReturnType<typeof makeService>, requestId: string, reason: string | undefined) {
  service.pending.set(requestId, reason);
}

afterEach(() => {
  OpenCodeProvider.setHarnessHost(null);
  OpenCodeProvider.setShellEnvironmentLoader(null);
  OpenCodeProvider.setEnhancedPathLoader(null);
});

describe('OpenCodeProvider harness', () => {
  it('getPendingPromptReason gives harness-ask and getToolPermissionService gives the service', () => {
    const service = makeService();
    const provider = new OpenCodeProvider({ permissionService: service as any, protocol: {} as any });
    startPending(service, RID, 'harness-ask');
    expect(provider.getPendingPromptReason(RID)).toBe('harness-ask');
    expect(provider.getToolPermissionService()).toBe(service);
  });

  it('buildOpenCodeEnvironment holds OPENCODE_CONFIG_CONTENT, NIMBALYST_HARNESS_URL and NIMBALYST_HARNESS_TOKEN when a host is set', () => {
    OpenCodeProvider.setHarnessHost({
      getPluginLaunchConfig: () => ({ pluginPath: '/r/opencode-harness-plugin.mjs', endpointUrl: 'http://127.0.0.1:5', token: 'tok' }),
    } as unknown as OpenCodeHarnessHost);
    const env = (OpenCodeProvider as any).buildOpenCodeEnvironment() as Record<string, string>;
    expect(Object.keys(env)).toEqual(expect.arrayContaining(['OPENCODE_CONFIG_CONTENT', 'NIMBALYST_HARNESS_URL', 'NIMBALYST_HARNESS_TOKEN']));
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toEqual({ plugin: ['file:///r/opencode-harness-plugin.mjs'] });
  });
});
