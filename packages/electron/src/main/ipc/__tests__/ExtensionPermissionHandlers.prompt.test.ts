// @vitest-environment node
/**
 * A first-use consent prompt that nobody answers must not keep a backend
 * module off in every workspace until the app restarts.
 *
 * Seen with 12 workspaces opening at once: one prompt went to workspace A's
 * window, the other workspaces' starts joined that same prompt, and nobody
 * answered it in A's window. These tests drive the real prompt bridge
 * (`permissionPrompt.ts` plus the IPC handlers) with fake windows and check
 * the three ways out: focusing a waiting workspace's window shows the prompt
 * there, closing the prompt's window sends it to another window, and
 * "enable" in Settings answers the stuck prompt and starts the module.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeWindow {
  id: number;
  isDestroyed: () => boolean;
  webContents: { send: ReturnType<typeof vi.fn> };
  once: (event: string, cb: () => void) => void;
  closedListeners: Array<() => void>;
}

const handleHandlers = new Map<string, (...args: any[]) => unknown>();
const onHandlers = new Map<string, (...args: any[]) => unknown>();
const appListeners = new Map<string, Array<(...args: any[]) => void>>();
const windows: FakeWindow[] = [];
const windowStateMap = new Map<number, { workspacePath: string }>();
let focusedId: number | null = null;
const grantModulePermissions = vi.fn(() => []);
const startBackendModule = vi.fn(async () => {});

vi.mock('electron', () => ({
  app: {
    on: (event: string, cb: (...args: any[]) => void) => {
      appListeners.set(event, [...(appListeners.get(event) ?? []), cb]);
    },
  },
  BrowserWindow: {
    getAllWindows: () => windows.filter((w) => !w.isDestroyed()),
    getFocusedWindow: () => windows.find((w) => w.id === focusedId) ?? null,
    fromWebContents: (wc: unknown) => windows.find((w) => w.webContents === wc) ?? null,
  },
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => unknown) => handleHandlers.set(channel, handler),
  safeOn: (channel: string, handler: (...args: any[]) => unknown) => onHandlers.set(channel, handler),
}));
vi.mock('../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } },
}));
vi.mock('../../extensions/permissionGrantStore', () => ({
  grantModulePermissions: (...args: unknown[]) => grantModulePermissions(...(args as [])),
  revokeModule: vi.fn(),
  listEffectiveGrants: vi.fn(() => []),
  listGrantsAtScope: vi.fn(() => []),
  listEnabledModules: vi.fn(() => []),
  isModuleEnabled: vi.fn(() => false),
  clearAllGrantsForExtension: vi.fn(),
}));
vi.mock('../../extensions/permissionRegistry', () => ({ listPermissionDescriptors: () => [] }));
vi.mock('../../extensions/PrivilegedExtensionHost', () => ({
  getPrivilegedExtensionHost: () => ({ onStateChanged: vi.fn(), list: () => [] }),
}));
vi.mock('../../extensions/permissionUsageTracker', () => ({
  getPermissionUsageTracker: () => ({}),
}));
// A getter, because vi.mock runs before the map above exists.
vi.mock('../../window/windowState', () => ({
  get windowStates() {
    return windowStateMap;
  },
}));
vi.mock('../../extensions/backendModuleLifecycle', () => ({
  getDefaultBackendModuleLifecycleDeps: () => ({}),
  startBackendModule: (...args: unknown[]) => startBackendModule(...(args as [])),
}));
vi.mock('../ExtensionHandlers', () => ({
  resolveExtensionBackendModules: async (extensionId: string) => ({
    extensionId,
    extensionName: 'Honcho',
    extensionPath: '/ext/honcho',
    // 'retired-permission' is not a known id: the grant must leave it out.
    modules: [{ id: MOD, permissions: ['workspace-files', 'retired-permission'] }],
  }),
}));

import { registerExtensionPermissionHandlers } from '../ExtensionPermissionHandlers';
import {
  raisePermissionPrompt,
  setPermissionPromptResolver,
  type PermissionPromptRequest,
} from '../../extensions/permissionPrompt';

const EXT = 'com.richter.honcho';
const MOD = 'honcho-runtime';

function addWindow(id: number, workspacePath: string): FakeWindow {
  let destroyed = false;
  const win: FakeWindow = {
    id,
    isDestroyed: () => destroyed,
    webContents: { send: vi.fn() },
    closedListeners: [],
    once: (event, cb) => {
      if (event === 'closed') win.closedListeners.push(cb);
    },
  };
  // Closing the window marks it destroyed, then fires its 'closed' listeners.
  (win as any).close = () => {
    destroyed = true;
    for (const cb of win.closedListeners) cb();
  };
  windows.push(win);
  windowStateMap.set(id, { workspacePath });
  for (const cb of appListeners.get('browser-window-created') ?? []) cb({}, win);
  return win;
}

function request(workspacePath: string): PermissionPromptRequest {
  return {
    id: `prompt-${workspacePath}`,
    extensionId: EXT,
    extensionName: 'Honcho',
    moduleId: MOD,
    purpose: 'Talk to the memory server',
    declaredPermissions: ['network.outbound' as any],
    workspacePath,
    reason: { kind: 'first-use' },
    raisedAt: 0,
  };
}

function sentOn(win: FakeWindow, channel: string): any[] {
  return win.webContents.send.mock.calls
    .filter((call: any[]) => call[0] === channel)
    .map((call: any[]) => call[1]);
}

function raisedIds(win: FakeWindow): string[] {
  return sentOn(win, 'ext-permission-prompt:raise').map((payload) => payload.id);
}

function resolvedIds(win: FakeWindow): string[] {
  return sentOn(win, 'ext-permission-prompt:resolved').map((payload) => payload.promptId);
}

beforeEach(() => {
  handleHandlers.clear();
  onHandlers.clear();
  appListeners.clear();
  windows.length = 0;
  windowStateMap.clear();
  focusedId = null;
  grantModulePermissions.mockClear();
  startBackendModule.mockClear();
  setPermissionPromptResolver(null);
  registerExtensionPermissionHandlers();
});

describe('a missed extension permission prompt can still be answered', () => {
  it('shows the prompt in a waiting workspace window when that window gains focus, and that window can answer it', async () => {
    const winA = addWindow(1, '/ws/a');
    const winB = addWindow(2, '/ws/b');

    const startA = raisePermissionPrompt(request('/ws/a'));
    const startB = raisePermissionPrompt(request('/ws/b')); // joins A's prompt
    expect(raisedIds(winA)).toEqual(['prompt-/ws/a']);
    expect(raisedIds(winB)).toEqual([]);

    // The user works in B's window and never sees A's modal.
    focusedId = 2;
    for (const cb of appListeners.get('browser-window-focus') ?? []) cb({}, winB);
    expect(raisedIds(winB)).toEqual(['prompt-/ws/a']);

    onHandlers.get('ext-permission-prompt:resolve')!(
      { sender: winB.webContents },
      { promptId: 'prompt-/ws/a', resolution: { decision: 'enable-global' } }
    );

    expect(await Promise.all([startA, startB])).toEqual([
      { decision: 'enable-global' },
      { decision: 'enable-global' },
    ]);
    // Both windows close their modal.
    expect(resolvedIds(winA)).toEqual(['prompt-/ws/a']);
    expect(resolvedIds(winB)).toEqual(['prompt-/ws/a']);
  });

  it('does not show the prompt in a focused window whose workspace does not wait on it', () => {
    addWindow(1, '/ws/a');
    const winC = addWindow(3, '/ws/c');

    void raisePermissionPrompt(request('/ws/a'));
    for (const cb of appListeners.get('browser-window-focus') ?? []) cb({}, winC);

    expect(raisedIds(winC)).toEqual([]);
    onHandlers.get('ext-permission-prompt:resolve')!(
      { sender: winC.webContents },
      { promptId: 'prompt-/ws/a', resolution: { decision: 'enable-global' } }
    );
    expect(resolvedIds(winC)).toEqual([]);
    // Clean up the open prompt so the next test starts fresh.
    onHandlers.get('ext-permission-prompt:resolve')!(
      { sender: windows[0].webContents },
      { promptId: 'prompt-/ws/a', resolution: { decision: 'not-now' } }
    );
  });

  it('sends the prompt to a waiting workspace window when the window that held it closes', async () => {
    const winA = addWindow(1, '/ws/a');
    const winB = addWindow(2, '/ws/b');

    const startA = raisePermissionPrompt(request('/ws/a'));
    const startB = raisePermissionPrompt(request('/ws/b'));
    (winA as any).close();

    expect(raisedIds(winB)).toEqual(['prompt-/ws/a']);
    onHandlers.get('ext-permission-prompt:resolve')!(
      { sender: winB.webContents },
      { promptId: 'prompt-/ws/a', resolution: { decision: 'enable-global' } }
    );
    expect(await Promise.all([startA, startB])).toEqual([
      { decision: 'enable-global' },
      { decision: 'enable-global' },
    ]);
  });

  it('"enable for all workspaces" in Settings answers the stuck prompt and starts the module', async () => {
    const winA = addWindow(1, '/ws/a');
    const start = raisePermissionPrompt(request('/ws/a'));

    const result = await handleHandlers.get('ext-permissions:enable-module')!(
      {},
      { extensionId: EXT, moduleId: MOD, scope: 'global' }
    );

    expect(result).toEqual({ success: true });
    expect(grantModulePermissions).toHaveBeenCalledWith({
      extensionId: EXT,
      moduleId: MOD,
      permissions: ['workspace-files'],
      scope: 'global',
      workspacePath: undefined,
    });
    expect(await start).toEqual({ decision: 'enable-global' });
    expect(resolvedIds(winA)).toEqual(['prompt-/ws/a']);
    expect(startBackendModule).toHaveBeenCalledWith(EXT, MOD, undefined, {});
  });

  it('enable-module refuses a workspace-scope call with no workspacePath', async () => {
    await expect(
      handleHandlers.get('ext-permissions:enable-module')!({}, { extensionId: EXT, moduleId: MOD, scope: 'workspace' })
    ).rejects.toThrow(/workspacePath is required/);
    expect(grantModulePermissions).not.toHaveBeenCalled();
  });
});
