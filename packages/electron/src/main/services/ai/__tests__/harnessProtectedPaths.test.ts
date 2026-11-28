// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const fixture = vi.hoisted(() => ({
  packaged: false,
  root: '/pkg/electron',
  res: '/res/dir',
  stores: ['/data/app-store.json', '/data/workspace-store.json'],
}));
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return fixture.packaged;
    },
  },
}));
vi.mock('../../../utils/appPaths', () => ({ getPackageRoot: () => fixture.root }));
vi.mock('../../../utils/store', () => ({ getSettingsStorePaths: () => fixture.stores }));
// The mocks below only let `codexShellTrackingHost` load; this file never reads them.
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
// The receiver reads the stop flag. The real module pulls in the analytics service, which needs a real Electron app.
vi.mock('../harnessStop', () => ({ isHarnessStopped: () => false }));

import { getSettingsStorePaths } from '../../../utils/store';
import { prepareShellTracking } from '../codexShellTrackingHost';
import {
  codexHookScriptPath,
  getFixedProtectedPaths,
  openCodePluginPath,
  shellParserWasmPaths,
} from '../harnessProtectedPaths';

const RES = fixture.res;
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

const setPackaged = (value: boolean) => {
  fixture.packaged = value;
};

beforeEach(() => {
  Object.defineProperty(process, 'resourcesPath', { value: RES, configurable: true, writable: true });
  // The real hook script lives in the package root, so the dev form must point there.
  fixture.root = new URL('../../../../../', import.meta.url).pathname.replace(/\/$/, '');
  setPackaged(false);
});

afterEach(() => {
  if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
  else delete (process as { resourcesPath?: string }).resourcesPath;
});

it('the list holds the Codex hook script path', () => expect(getFixedProtectedPaths()).toContain(codexHookScriptPath()));
it('the list holds the OpenCode plugin path', () => expect(getFixedProtectedPaths()).toContain(openCodePluginPath()));
it('the list holds both settings store paths', () =>
  expect(getFixedProtectedPaths()).toEqual(expect.arrayContaining(getSettingsStorePaths())));
it('prepareShellTracking passes codexHookScriptPath() to the hook command', async () => {
  const registration = await prepareShellTracking('s1', '/w', false);
  try {
    expect(registration!.command).toContain(codexHookScriptPath());
  } finally {
    registration?.dispose();
  }
});
it('openCodePluginPath gives the packaged and the dev form', () => {
  setPackaged(true);
  expect(openCodePluginPath()).toBe(join(RES, 'opencode-harness-plugin.mjs'));
  setPackaged(false);
  expect(openCodePluginPath()).toBe(join(fixture.root, 'resources', 'opencode-harness-plugin.mjs'));
});
it('shellParserWasmPaths gives two paths under process.resourcesPath when packaged', () => {
  setPackaged(true);
  const p = shellParserWasmPaths();
  expect([p.coreWasm, p.bashWasm].every((x) => x.startsWith(RES))).toBe(true);
});
it('shellParserWasmPaths gives two wasm files that exist on disk in the dev form', () => {
  setPackaged(false);
  const p = shellParserWasmPaths();
  expect(p.coreWasm.endsWith('web-tree-sitter.wasm')).toBe(true);
  expect(p.bashWasm.endsWith('tree-sitter-bash.wasm')).toBe(true);
  expect(existsSync(p.coreWasm)).toBe(true);
  expect(existsSync(p.bashWasm)).toBe(true);
});
