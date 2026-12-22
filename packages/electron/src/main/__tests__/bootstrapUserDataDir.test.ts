// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const REAL = '/real/appData/nimbalyst';
const CUSTOM = '/isolated/parent/profile';

const state = vi.hoisted(() => ({
  paths: {} as Record<string, string>,
  atIndexLoad: undefined as Record<string, string> | undefined,
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: (name: string) => state.paths[name],
    setPath: (name: string, value: string) => { state.paths[name] = value; },
    commandLine: { appendSwitch: vi.fn() },
  },
}));
vi.mock('../utils/privateSettingsStore', () => ({
  default: class { get(_key: string, fallback: unknown) { return fallback; } },
  hardenExistingSettings: vi.fn(),
}));
vi.mock('../services/sync/nodeAesGcm', () => ({}));
async function loadBootstrap(): Promise<Record<string, string> | undefined> {
  vi.resetModules();
  // Stands in for the whole app graph. Modules in it open settings stores while
  // they load, so the paths at this moment decide which files those stores use.
  // Registered per load because vitest runs a mock factory once.
  vi.doMock('../index.js', () => {
    state.atIndexLoad = { ...state.paths };
    return {};
  });
  state.paths = { userData: REAL, appData: '/real/appData' };
  state.atIndexLoad = undefined;
  const listeners = process.listeners('uncaughtException');
  await import('../bootstrap');
  for (const listener of process.listeners('uncaughtException')) {
    if (!listeners.includes(listener)) process.off('uncaughtException', listener);
  }
  return state.atIndexLoad;
}

const realArgv = process.argv;
afterEach(() => {
  vi.unstubAllEnvs();
  process.argv = realArgv;
});

describe('bootstrap user data directory', () => {
  it('applies NIMBALYST_USER_DATA_DIR before the app graph loads', async () => {
    vi.stubEnv('NIMBALYST_USER_DATA_DIR', CUSTOM);
    expect(await loadBootstrap()).toEqual({ userData: CUSTOM, appData: '/isolated/parent' });
  });

  it('applies --user-data-dir before the app graph loads', async () => {
    vi.stubEnv('NIMBALYST_USER_DATA_DIR', '');
    process.argv = [...realArgv, `--user-data-dir=${CUSTOM}`];
    expect(await loadBootstrap()).toEqual({ userData: CUSTOM, appData: '/isolated/parent' });
  });

  it('keeps the default folder when no override is set', async () => {
    vi.stubEnv('NIMBALYST_USER_DATA_DIR', '');
    expect(await loadBootstrap()).toEqual({ userData: REAL, appData: '/real/appData' });
  });
});
