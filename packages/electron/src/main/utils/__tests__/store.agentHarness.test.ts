// @vitest-environment node
/**
 * The workspace's default agent harness path, and the list of settings store
 * files. Later work stops agents from writing to those store files, so the
 * path list has to name both files and keep them apart.
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';

let backing: Record<string, unknown> = {};

// Same in-memory stand-in for electron-store as store.workspaceCache.test.ts,
// except each store gets its own path from its name, so the two paths differ.
vi.mock('electron-store', () => {
  class FakeStore {
    path: string;
    events = new EventEmitter();
    constructor(options?: { name?: string }) {
      this.path = '/mock/' + (options?.name ?? 'config') + '.json';
    }
    get store() {
      return JSON.parse(JSON.stringify(backing));
    }
    get(key: string, defaultValue?: unknown) {
      return JSON.parse(JSON.stringify(backing))[key] ?? defaultValue;
    }
    set(key: string, value: unknown) {
      backing[key] = JSON.parse(JSON.stringify(value));
      this.events.emit('change');
    }
    delete(key: string) {
      delete backing[key];
      this.events.emit('change');
    }
  }
  return { default: FakeStore };
});

describe('workspace default harness path', () => {
  beforeEach(async () => {
    backing = {};
    const { invalidateWorkspaceStoreCache } = await import('../store');
    invalidateWorkspaceStoreCache();
  });

  it('returns the path after updateWorkspaceState sets it', async () => {
    const { getWorkspaceHarnessDefaultPath, updateWorkspaceState } = await import('../store');
    updateWorkspaceState('/ws', state => {
      state.agentHarness = { defaultPath: '/ws/a.harness' };
    });
    expect(getWorkspaceHarnessDefaultPath('/ws')).toBe('/ws/a.harness');
  });

  it('returns undefined when the field is missing', async () => {
    const { getWorkspaceHarnessDefaultPath } = await import('../store');
    expect(getWorkspaceHarnessDefaultPath('/other')).toBeUndefined();
  });

  it('returns undefined for an empty string (a cleared default)', async () => {
    const { getWorkspaceHarnessDefaultPath, updateWorkspaceState } = await import('../store');
    updateWorkspaceState('/ws', state => {
      state.agentHarness = { defaultPath: '' };
    });
    expect(getWorkspaceHarnessDefaultPath('/ws')).toBeUndefined();
  });
});

describe('settings store paths', () => {
  it('returns two different settings store paths; the workspace one ends with workspace-settings.json', async () => {
    const { getSettingsStorePaths } = await import('../store');
    const [app, ws] = getSettingsStorePaths();
    expect(app).not.toBe(ws);
    expect(ws.endsWith('workspace-settings.json')).toBe(true);
  });
});
