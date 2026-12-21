// @vitest-environment node
/**
 * Main announces two things about model sources: a provider's catalog changed,
 * and a provider's status changed (a check started or ended). Components never
 * subscribe to IPC themselves, so each announcement must reach them through an
 * atom that the central listener bumps.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../index', async () => ({ store: (await import('jotai')).createStore() }));

const handlers = new Map<string, (payload: unknown) => void>();
const unsubscribed: string[] = [];

beforeEach(() => {
  // A fresh store and fresh atoms for every test, so the version counts start at zero.
  vi.resetModules();
  handlers.clear();
  unsubscribed.length = 0;
  vi.stubGlobal('window', {
    electronAPI: {
      on: vi.fn((channel: string, handler: (payload: unknown) => void) => {
        handlers.set(channel, handler);
        return () => {
          unsubscribed.push(channel);
        };
      }),
    },
  });
});

async function load() {
  const { store } = await import('../../index');
  const atoms = await import('../../atoms/modelCatalogAtoms');
  const { initModelCatalogListeners } = await import('../modelCatalogListeners');
  return { store, atoms, dispose: initModelCatalogListeners() };
}

describe('initModelCatalogListeners', () => {
  it('bumps the catalog atom for a catalog change and the status atom for a status change, each with its provider', async () => {
    const { store, atoms } = await load();

    handlers.get('ai:model-catalog-changed')?.({ provider: 'openai-codex' });
    expect(store.get(atoms.modelCatalogChangeAtom)).toEqual({ version: 1, provider: 'openai-codex' });
    expect(store.get(atoms.modelSourceStatusChangeAtom)).toBeNull();

    handlers.get('ai:model-source-status-changed')?.({ provider: 'claude-code' });
    handlers.get('ai:model-source-status-changed')?.({ provider: 'claude-code' });
    expect(store.get(atoms.modelSourceStatusChangeAtom)).toEqual({ version: 2, provider: 'claude-code' });
    expect(store.get(atoms.modelCatalogChangeAtom)?.version).toBe(1);
  });

  it('uses an empty provider when the payload names none', async () => {
    const { store, atoms } = await load();

    handlers.get('ai:model-source-status-changed')?.(null);
    handlers.get('ai:model-catalog-changed')?.({ provider: 7 });

    expect(store.get(atoms.modelSourceStatusChangeAtom)).toEqual({ version: 1, provider: '' });
    expect(store.get(atoms.modelCatalogChangeAtom)).toEqual({ version: 1, provider: '' });
  });

  it('the function it returns removes both subscriptions', async () => {
    const { dispose } = await load();
    expect([...handlers.keys()].sort()).toEqual(['ai:model-catalog-changed', 'ai:model-source-status-changed']);

    dispose();

    expect(unsubscribed.sort()).toEqual(['ai:model-catalog-changed', 'ai:model-source-status-changed']);
  });
});
