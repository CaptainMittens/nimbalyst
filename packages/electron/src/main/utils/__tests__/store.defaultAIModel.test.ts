// @vitest-environment node
/**
 * The default AI model seeds new sessions. An empty model means "no default":
 * Remove on a model that its tool no longer offers sends one, and the app then
 * acts as if the user never picked a default. electron-store cannot hold
 * `undefined`, so the empty model must delete the key instead of storing `''`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

let backing: Record<string, unknown> = {};

// In-memory stand-in for electron-store, as in store.openCodeModelCatalog.test.ts.
vi.mock('electron-store', () => {
  class FakeStore {
    path = '/mock/path/config.json';
    get store() {
      return JSON.parse(JSON.stringify(backing));
    }
    get(key: string, fallback?: unknown) {
      return key in backing ? JSON.parse(JSON.stringify(backing[key])) : fallback;
    }
    set(key: string, value: unknown) {
      backing[key] = JSON.parse(JSON.stringify(value));
    }
    delete(key: string) {
      delete backing[key];
    }
  }
  return { default: FakeStore };
});

describe('default AI model store', () => {
  beforeEach(() => {
    backing = {};
  });

  it('an empty default deletes the key, and the getter returns undefined', async () => {
    const { getDefaultAIModel, setDefaultAIModel } = await import('../store');

    setDefaultAIModel('claude-code:opus');
    expect(getDefaultAIModel()).toBe('claude-code:opus');

    setDefaultAIModel('');

    expect('defaultAIModel' in backing).toBe(false);
    expect(getDefaultAIModel()).toBeUndefined();
  });
});
