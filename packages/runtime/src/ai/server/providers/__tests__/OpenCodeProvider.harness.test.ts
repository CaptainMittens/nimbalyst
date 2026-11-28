// @vitest-environment node
/**
 * The OpenCode provider and the harness: the two public prompt methods, and the three launch
 * values that load the harness plugin into the OpenCode server.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeProvider } from '../OpenCodeProvider';
import type { OpenCodeHarnessHost } from '../../harness/openCodeHarnessHostTypes';

const RID = 'harness-request';
const PLUGIN_URL = 'file:///r/opencode-harness-plugin.mjs';

/** Sets a fake harness host that has an endpoint. */
function setHost(): void {
  OpenCodeProvider.setHarnessHost({
    getPluginLaunchConfig: () => ({ pluginPath: '/r/opencode-harness-plugin.mjs', endpointUrl: 'http://127.0.0.1:5', token: 'tok' }),
  } as unknown as OpenCodeHarnessHost);
}

/** Builds the server environment, reaching the private static method as the sibling tests do. */
const buildEnv = () => (OpenCodeProvider as any).buildOpenCodeEnvironment() as Record<string, string>;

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
  vi.restoreAllMocks();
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
    setHost();
    const env = buildEnv();
    expect(Object.keys(env)).toEqual(expect.arrayContaining(['OPENCODE_CONFIG_CONTENT', 'NIMBALYST_HARNESS_URL', 'NIMBALYST_HARNESS_TOKEN']));
  });

  it('with no existing OPENCODE_CONFIG_CONTENT the value is { plugin: [url] }', () => {
    setHost();
    expect(JSON.parse(buildEnv().OPENCODE_CONFIG_CONTENT)).toEqual({ plugin: [PLUGIN_URL] });
  });

  it('an existing inline config keeps its keys and gets the plugin added to its list', () => {
    setHost();
    OpenCodeProvider.setShellEnvironmentLoader(() => ({ OPENCODE_CONFIG_CONTENT: '{ "model": "x", "plugin": ["a"] }' }));
    expect(JSON.parse(buildEnv().OPENCODE_CONFIG_CONTENT)).toEqual({ model: 'x', plugin: ['a', PLUGIN_URL] });
  });

  it('the plugin is not added twice when the existing config already lists it', () => {
    setHost();
    OpenCodeProvider.setShellEnvironmentLoader(() => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [PLUGIN_URL] }) }));
    expect(JSON.parse(buildEnv().OPENCODE_CONFIG_CONTENT)).toEqual({ plugin: [PLUGIN_URL] });
  });

  it('an existing value that is not JSON stays unchanged, the plugin is left out and one warning is logged', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setHost();
    OpenCodeProvider.setShellEnvironmentLoader(() => ({ OPENCODE_CONFIG_CONTENT: 'not json' }));
    const env = buildEnv();
    expect(env.OPENCODE_CONFIG_CONTENT).toBe('not json');
    expect(env).not.toHaveProperty('NIMBALYST_HARNESS_URL');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
