// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIModel } from '../../types';
import {
  SAVED_LIST_STALE_MS,
  checkProvider,
  configureDetectedModelCatalog,
  decorateCatalogRows,
  getCatalogState,
  getModelSourceStatuses,
  hasDetectionSource,
  markModelPicked,
  recordCheckFailure,
  recordReportedList,
  registerDetectionSource,
  requestBackgroundCheck,
  requestExplicitCheck,
  resetDetectedModelCatalogForTests,
  runDetection,
} from '../detectedModelCatalog';
import { NEW_TAG_MS } from '../firstSeen';
import {
  ModelDetectionError,
  type DetectedModelRecord,
  type DetectionSource,
  type FirstSeenRecord,
  type SavedModelList,
} from '../types';

const T0 = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const OPUS = 'claude-code:opus';
const OPUS_5 = 'claude-code:opus-5';
const MYTHOS = 'claude-code:claude-mythos-5-2';

const rec = (rowId: string, displayName = rowId): DetectedModelRecord => ({
  rowId,
  model: rowId.split(':')[1],
  displayName,
});
const row = (id: string): AIModel => ({ id, name: id, provider: 'claude-code' });
const saved = (
  models: DetectedModelRecord[],
  cacheKey = 'k1',
  refreshedAt = T0 - 1000,
  provider = 'claude-code'
): SavedModelList => ({ version: 1, provider, cacheKey, refreshedAt, models });
const idsOf = (models: DetectedModelRecord[] | null | undefined) => models?.map((m) => m.rowId);

type Detect = DetectedModelRecord[] | Error | (() => Promise<DetectedModelRecord[]>);
function source(detect: Detect, key = 'k1', provider = 'claude-code'): DetectionSource {
  return {
    provider,
    getCacheKey: () => key,
    detect: vi.fn(async () => {
      if (detect instanceof Error) throw detect;
      return typeof detect === 'function' ? detect() : detect;
    }),
  };
}

// The module under test uses no timers, so one macrotask lets every pending promise step finish.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Initial {
  lists?: SavedModelList[];
  firstSeen?: FirstSeenRecord[];
  autoCheck?: boolean;
}
function makeDeps(initial: Initial) {
  return {
    persistence: {
      loadAll: vi.fn(() => ({ lists: initial.lists ?? [], firstSeen: initial.firstSeen ?? [] })),
      saveList: vi.fn<(record: SavedModelList) => void>(),
      saveFirstSeen: vi.fn<(record: FirstSeenRecord) => void>(),
    },
    getRetainedModelIds: vi.fn<(provider: string) => string[]>(() => []),
    isAutoCheckEnabled: vi.fn(() => initial.autoCheck ?? true),
    onNewModels: vi.fn<(provider: string, rowIds: string[]) => void>(),
    onListChanged: vi.fn<(provider: string) => void>(),
    onStatusChanged: vi.fn<(provider: string) => void>(),
  };
}
let deps: ReturnType<typeof makeDeps>;
function configure(initial: Initial = {}): void {
  resetDetectedModelCatalogForTests();
  deps = makeDeps(initial);
  configureDetectedModelCatalog(deps);
}

beforeEach(() => configure());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('first seen and the New tag', () => {
  it('records a silent baseline on the first success', async () => {
    const { state } = await runDetection(source([rec(OPUS)]), T0);
    expect(state.status.state).toBe('up-to-date');
    expect(state.status.newModelIds).toEqual([]);
    expect(deps.onNewModels).not.toHaveBeenCalled();
    expect(deps.persistence.saveFirstSeen).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'claude-code', firstSeen: { [OPUS]: 0 } })
    );
    expect(decorateCatalogRows('claude-code', [row(OPUS)], T0 + 1)[0].isNew).toBeUndefined();
  });

  it('marks a later new id as New and reports it once', async () => {
    await runDetection(source([rec(OPUS)]), T0);
    const { state, changed } = await runDetection(source([rec(OPUS), rec(MYTHOS)]), T0 + 1);
    expect(changed).toBe(true);
    expect(state.status.state).toBe('new-models');
    expect(state.status.newModelIds).toEqual([MYTHOS]);
    expect(deps.onNewModels).toHaveBeenCalledWith('claude-code', [MYTHOS]);
    expect(decorateCatalogRows('claude-code', [row(MYTHOS)], T0 + 2)[0].isNew).toBe(true);

    await runDetection(source([rec(OPUS), rec(MYTHOS)]), T0 + 3);
    expect(deps.onNewModels).toHaveBeenCalledTimes(1);
  });

  it('clears New on the first pick', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0 + 2);
    await runDetection(source([rec(OPUS)]), T0);
    await runDetection(source([rec(OPUS), rec(MYTHOS)]), T0 + 1);
    deps.persistence.saveFirstSeen.mockClear();
    deps.onStatusChanged.mockClear();

    // A model that was never New has nothing to clear: no write and no status change.
    markModelPicked('claude-code', OPUS);
    expect(deps.persistence.saveFirstSeen).not.toHaveBeenCalled();
    expect(deps.onStatusChanged).not.toHaveBeenCalled();

    markModelPicked('claude-code', MYTHOS);
    expect(decorateCatalogRows('claude-code', [row(MYTHOS)], T0 + 2)[0].isNew).toBeUndefined();
    expect(getCatalogState('claude-code', T0 + 2).status).toMatchObject({
      state: 'up-to-date',
      newModelIds: [],
    });
    expect(deps.persistence.saveFirstSeen).toHaveBeenCalledWith(
      expect.objectContaining({ picked: [MYTHOS] })
    );
    expect(deps.onStatusChanged).toHaveBeenCalledWith('claude-code');
    expect(deps.onListChanged).not.toHaveBeenCalled();
  });

  it('clears New 7 days after the id first appeared', async () => {
    await runDetection(source([rec(OPUS)]), T0);
    await runDetection(source([rec(OPUS), rec(MYTHOS)]), T0 + 1);
    const isNewAt = (now: number) => decorateCatalogRows('claude-code', [row(MYTHOS)], now)[0].isNew;

    expect(isNewAt(T0 + 1 + NEW_TAG_MS - 1)).toBe(true);
    expect(isNewAt(T0 + 1 + NEW_TAG_MS)).toBeUndefined();
    expect(getCatalogState('claude-code', T0 + 1 + NEW_TAG_MS).status).toMatchObject({
      state: 'up-to-date',
      newModelIds: [],
    });
  });

  it('does not call an id New while the list does not carry it, and does not report it twice', async () => {
    await runDetection(source([rec(OPUS)], 'k1'), T0);
    await runDetection(source([rec(OPUS), rec(MYTHOS)], 'k1'), T0 + 1);

    // Another login lacks the model: no banner and no tag for it.
    const other = await runDetection(source([rec(OPUS)], 'k2'), T0 + 2);
    expect(other.state.status).toMatchObject({ state: 'up-to-date', newModelIds: [] });
    expect(decorateCatalogRows('claude-code', [row(MYTHOS)], T0 + 2)[0].isNew).toBeUndefined();

    // Back on the first login the model returns, still New, and is not reported again.
    const back = await runDetection(source([rec(OPUS), rec(MYTHOS)], 'k1'), T0 + 3);
    expect(back.state.status.newModelIds).toEqual([MYTHOS]);
    expect(deps.onNewModels).toHaveBeenCalledTimes(1);
  });
});

describe('saved list', () => {
  it('serves a saved list before any check, whatever its key', () => {
    configure({ lists: [saved([rec(OPUS)], 'key-from-the-last-run')] });
    const state = getCatalogState('claude-code', T0);
    expect(idsOf(state.models)).toEqual([OPUS]);
    expect(state.status).toMatchObject({
      state: 'saved-list',
      origin: 'saved',
      checking: false,
      checkedAt: null,
      refreshedAt: T0 - 1000,
      modelCount: 1,
      stale: false,
    });
    expect(getCatalogState('openai', T0)).toEqual({
      models: null,
      status: expect.objectContaining({ state: 'built-in', origin: 'built-in', modelCount: 0 }),
    });
  });

  it('keeps the saved list when a check fails', async () => {
    configure({ lists: [saved([rec(OPUS)])] });
    const { state, changed } = await runDetection(
      source(new ModelDetectionError('cannot-reach', 'offline')),
      T0
    );
    expect(idsOf(state.models)).toEqual([OPUS]);
    expect(state.status).toMatchObject({ state: 'cannot-reach', origin: 'saved', message: 'offline' });
    expect(changed).toBe(false);
    expect(deps.persistence.saveList).not.toHaveBeenCalled();
  });

  it('never serves a saved list under another cache key', async () => {
    configure({ lists: [saved([rec(OPUS)], 'k1')] });
    const { state, changed } = await runDetection(
      source(new ModelDetectionError('cannot-reach', 'offline'), 'k2'),
      T0
    );
    expect(state.models).toBeNull();
    expect(state.status).toMatchObject({
      state: 'cannot-reach',
      origin: 'built-in',
      modelCount: 0,
      refreshedAt: null,
    });
    // The picker goes from the saved list to the built-in list, so this counts as a change.
    expect(changed).toBe(true);
    expect(getCatalogState('claude-code', T0 + 1).models).toBeNull();
  });

  it('marks a saved list older than 24 h as stale', () => {
    configure({ lists: [saved([rec(OPUS)], 'k1', T0 - SAVED_LIST_STALE_MS - 1)] });
    expect(getCatalogState('claude-code', T0).status.stale).toBe(true);

    configure({ lists: [saved([rec(OPUS)], 'k1', T0 - SAVED_LIST_STALE_MS)] });
    expect(getCatalogState('claude-code', T0).status.stale).toBe(false);
  });

  it('saves only after a success and only when the list changed', async () => {
    const same = source([rec(OPUS)]);
    await runDetection(same, T0);
    await runDetection(same, T0 + 1);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(1);

    await runDetection(source(new Error('boom')), T0 + 2);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(1);

    await runDetection(source([rec(OPUS), rec(OPUS_5)]), T0 + 3);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(2);
    expect(deps.persistence.saveList).toHaveBeenLastCalledWith({
      version: 1,
      provider: 'claude-code',
      cacheKey: 'k1',
      refreshedAt: T0 + 3,
      models: [rec(OPUS), rec(OPUS_5)],
    });
  });

  it('saves an identical list again when the key changes or the saved copy is older than 24 h', async () => {
    await runDetection(source([rec(OPUS)], 'k1'), T0);
    await runDetection(source([rec(OPUS)], 'k2'), T0 + 1);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(2);

    await runDetection(source([rec(OPUS)], 'k2'), T0 + 1 + SAVED_LIST_STALE_MS);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(2);

    await runDetection(source([rec(OPUS)], 'k2'), T0 + 2 + SAVED_LIST_STALE_MS);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(3);
  });

  it('counts an effort-level change as a change', async () => {
    await runDetection(source([rec(OPUS)]), T0);
    const { changed } = await runDetection(
      source([{ ...rec(OPUS), effortLevels: ['low', 'high'] }]),
      T0 + 1
    );
    expect(changed).toBe(true);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(2);
  });

  it('records a reported list without saving it when persist is false', () => {
    const { state, changed } = recordReportedList(
      'opencode',
      [rec('opencode:a/b')],
      { cacheKey: 'bin', persist: false },
      T0
    );
    expect(changed).toBe(true);
    expect(state.status).toMatchObject({
      state: 'up-to-date',
      origin: 'fresh',
      checkedAt: T0,
      refreshedAt: T0,
      modelCount: 1,
    });
    expect(deps.persistence.saveList).not.toHaveBeenCalled();
    expect(deps.persistence.saveFirstSeen).toHaveBeenCalledTimes(1);
    expect(deps.onStatusChanged).toHaveBeenCalledWith('opencode');
  });
});

describe('one run per provider', () => {
  it('runs one detection for two callers at once', async () => {
    const s = source([rec(OPUS)]);
    const [first, second] = await Promise.all([runDetection(s, T0), runDetection(s, T0)]);
    expect(s.detect).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });
});

describe('failures', () => {
  it('treats a plain Error as check-failed and never throws', async () => {
    const plain = await runDetection(source(new Error('boom')), T0);
    expect(plain.state.status).toMatchObject({
      state: 'check-failed',
      message: 'boom',
      origin: 'built-in',
    });

    const notAnError = await runDetection(source(() => Promise.reject('odd rejection')), T0 + 1);
    expect(notAnError.state.status).toMatchObject({ state: 'check-failed', message: 'odd rejection' });

    const noKey = source([rec(OPUS)]);
    noKey.getCacheKey = () => {
      throw new Error('no binary');
    };
    const keyFailure = await runDetection(noKey, T0 + 2);
    expect(noKey.detect).not.toHaveBeenCalled();
    expect(keyFailure.state.status).toMatchObject({ state: 'check-failed', message: 'no binary' });
  });

  it('recordCheckFailure keeps the saved list and sets the state', () => {
    configure({ lists: [saved([rec(OPUS)])] });
    const state = recordCheckFailure('claude-code', new ModelDetectionError('cannot-reach', 'offline'), T0);
    expect(idsOf(state.models)).toEqual([OPUS]);
    expect(state.status).toMatchObject({
      state: 'cannot-reach',
      origin: 'saved',
      message: 'offline',
      checkedAt: T0,
    });
  });

  it('keeps working when a host callback throws', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = (): never => {
      throw new Error('host failure');
    };
    resetDetectedModelCatalogForTests();
    configureDetectedModelCatalog({
      persistence: { loadAll: broken, saveList: broken, saveFirstSeen: broken },
      getRetainedModelIds: broken,
      isAutoCheckEnabled: broken,
      onNewModels: broken,
      onListChanged: broken,
      onStatusChanged: broken,
    });

    // A host that cannot say whether auto-check is on counts as off.
    const s = source([rec(OPUS)]);
    const skipped = await runDetection(s, T0);
    expect(s.detect).not.toHaveBeenCalled();
    expect(skipped.state.status.state).toBe('built-in');

    const { state } = await runDetection(s, T0, { explicit: true });
    expect(state.status.state).toBe('up-to-date');
    expect(idsOf(state.models)).toEqual([OPUS]);
    // The first run was cleaned up, so a second one starts.
    await runDetection(s, T0 + 1, { explicit: true });
    expect(s.detect).toHaveBeenCalledTimes(2);
    expect(decorateCatalogRows('claude-code', [row(OPUS)], T0)).toEqual([row(OPUS)]);
    expect(consoleError).toHaveBeenCalled();
  });
});

describe('retained models', () => {
  it('brings back a retained id as unavailable', async () => {
    await runDetection(source([rec(OPUS), rec(OPUS_5, 'Opus 5')]), T0);
    await runDetection(source([rec(OPUS)]), T0 + 1);
    deps.getRetainedModelIds.mockReturnValue([OPUS_5, OPUS_5, OPUS, 'claude-code:never-named']);

    const rows = decorateCatalogRows('claude-code', [row(OPUS)], T0 + 2);
    expect(deps.getRetainedModelIds).toHaveBeenCalledWith('claude-code');
    expect(rows[0]).toEqual(row(OPUS));
    expect(rows).toContainEqual(
      expect.objectContaining({ id: OPUS_5, name: 'Opus 5', provider: 'claude-code', unavailable: true })
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        id: 'claude-code:never-named',
        name: 'claude-code:never-named',
        unavailable: true,
      })
    );
    expect(rows.map((r) => r.id)).toEqual([OPUS, OPUS_5, 'claude-code:never-named']);
  });

  it('adds no retained rows when only the built-in list exists', async () => {
    deps.getRetainedModelIds.mockReturnValue([OPUS_5]);
    expect(decorateCatalogRows('claude-code', [row(OPUS)], T0)).toEqual([row(OPUS)]);

    // A failed check with no saved list still leaves the built-in list in use.
    await runDetection(source(new Error('boom')), T0);
    expect(decorateCatalogRows('claude-code', [row(OPUS)], T0 + 1)).toEqual([row(OPUS)]);
  });
});

describe('auto-check gate', () => {
  it('does not call the source when auto-check is off, and returns the saved or built-in state', async () => {
    configure({ autoCheck: false });
    const getCacheKey = vi.fn(() => 'k1');
    const s = { ...source([rec(OPUS)]), getCacheKey };
    const builtIn = await runDetection(s, T0);
    expect(s.detect).not.toHaveBeenCalled();
    expect(getCacheKey).not.toHaveBeenCalled();
    expect(builtIn.changed).toBe(false);
    expect(builtIn.state).toMatchObject({ models: null, status: { state: 'built-in', checking: false } });

    configure({ autoCheck: false, lists: [saved([rec(OPUS)])] });
    const fromSaved = await runDetection(s, T0);
    expect(s.detect).not.toHaveBeenCalled();
    expect(fromSaved.changed).toBe(false);
    expect(idsOf(fromSaved.state.models)).toEqual([OPUS]);
    expect(fromSaved.state.status.state).toBe('saved-list');
  });

  it('lets the next run through after requestExplicitCheck, and only that one', async () => {
    configure({ autoCheck: false });
    const s = source([rec(OPUS)]);
    requestExplicitCheck('claude-code');
    await runDetection(s, T0);
    expect(s.detect).toHaveBeenCalledTimes(1);

    await runDetection(s, T0 + 1);
    expect(s.detect).toHaveBeenCalledTimes(1);

    await runDetection(s, T0 + 2, { explicit: true });
    expect(s.detect).toHaveBeenCalledTimes(2);
  });

  it('runs checkProvider even when auto-check is off', async () => {
    configure({ autoCheck: false });
    const s = source([rec(OPUS)]);
    registerDetectionSource('claude-code', () => s);
    const { state } = await checkProvider('claude-code', T0);
    expect(s.detect).toHaveBeenCalledTimes(1);
    expect(idsOf(state.models)).toEqual([OPUS]);
  });
});

describe('status and announce hooks', () => {
  it('calls onStatusChanged and not onListChanged when a check fails with the same saved list', async () => {
    configure({ lists: [saved([rec(OPUS)])] });
    registerDetectionSource('claude-code', () =>
      source(new ModelDetectionError('cannot-reach', 'offline'))
    );
    const { changed } = await checkProvider('claude-code', T0);
    expect(changed).toBe(false);
    expect(deps.onStatusChanged).toHaveBeenCalledWith('claude-code');
    // One call when the check starts and one when it ends.
    expect(deps.onStatusChanged).toHaveBeenCalledTimes(2);
    expect(deps.onListChanged).not.toHaveBeenCalled();
  });

  it('reports checking, checkedAt for the last attempt and refreshedAt for the last success', async () => {
    const gate = Promise.withResolvers<DetectedModelRecord[]>();
    const run = runDetection(source(() => gate.promise), T0);
    expect(getCatalogState('claude-code', T0).status).toMatchObject({
      state: 'built-in',
      checking: true,
      checkedAt: null,
      refreshedAt: null,
    });

    gate.resolve([rec(OPUS)]);
    await run;
    expect(getCatalogState('claude-code', T0).status).toMatchObject({
      state: 'up-to-date',
      origin: 'fresh',
      checking: false,
      checkedAt: T0,
      refreshedAt: T0,
      modelCount: 1,
    });

    await runDetection(source(new Error('later failure')), T0 + 10);
    expect(getCatalogState('claude-code', T0 + 10).status).toMatchObject({
      state: 'check-failed',
      origin: 'saved',
      checking: false,
      checkedAt: T0 + 10,
      refreshedAt: T0,
      stale: false,
    });
  });

  it('announces a list change once and not for an identical list', async () => {
    registerDetectionSource('claude-code', () => source([rec(OPUS)]));
    await checkProvider('claude-code', T0);
    expect(deps.onListChanged).toHaveBeenCalledTimes(1);
    expect(deps.onListChanged).toHaveBeenCalledWith('claude-code');

    await checkProvider('claude-code', T0 + 1);
    expect(deps.onListChanged).toHaveBeenCalledTimes(1);
  });

  it('lists every registered source and every provider with a recorded state', () => {
    registerDetectionSource('claude-code', () => source([rec(OPUS)]));
    recordReportedList(
      'copilot-cli',
      [rec('copilot-cli:default')],
      { cacheKey: 'bin', persist: false },
      T0
    );
    expect(getModelSourceStatuses().map((s) => [s.provider, s.state])).toEqual([
      ['claude-code', 'built-in'],
      ['copilot-cli', 'up-to-date'],
    ]);
  });
});

describe('no source registered', () => {
  it('does nothing for a background request', async () => {
    registerDetectionSource('claude-code', () => source([rec(OPUS)]));
    requestBackgroundCheck('openai', 0, T0);
    await settle();
    expect(hasDetectionSource('openai')).toBe(false);
    expect(hasDetectionSource('claude-code')).toBe(true);
    expect(deps.onStatusChanged).not.toHaveBeenCalled();
    expect(getModelSourceStatuses().map((s) => s.provider)).toEqual(['claude-code']);
  });

  it('resolves checkProvider with the current state and no change', async () => {
    configure({ lists: [saved([rec(OPUS)], 'k1', T0 - 1000, 'openai')] });
    const result = await checkProvider('openai', T0);
    expect(result.changed).toBe(false);
    expect(result.state.status).toMatchObject({ state: 'saved-list', origin: 'saved' });
    expect(deps.onStatusChanged).not.toHaveBeenCalled();

    const unknown = await checkProvider('lmstudio', T0);
    expect(unknown).toMatchObject({
      changed: false,
      state: { models: null, status: { state: 'built-in' } },
    });
  });
});

describe('background checks', () => {
  it('waits maxAgeMs after a failed attempt and skips when auto-check is off', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const s = source(new ModelDetectionError('cannot-reach', 'offline'));
    registerDetectionSource('claude-code', () => s);

    requestBackgroundCheck('claude-code', HOUR);
    await settle();
    expect(s.detect).toHaveBeenCalledTimes(1);

    vi.setSystemTime(T0 + HOUR - 1);
    requestBackgroundCheck('claude-code', HOUR);
    await settle();
    expect(s.detect).toHaveBeenCalledTimes(1);

    vi.setSystemTime(T0 + HOUR);
    deps.isAutoCheckEnabled.mockReturnValue(false);
    requestBackgroundCheck('claude-code', HOUR);
    await settle();
    expect(s.detect).toHaveBeenCalledTimes(1);

    deps.isAutoCheckEnabled.mockReturnValue(true);
    requestBackgroundCheck('claude-code', HOUR);
    await settle();
    expect(s.detect).toHaveBeenCalledTimes(2);
  });

  it('runs background checks for different providers one after another', async () => {
    const gate = Promise.withResolvers<DetectedModelRecord[]>();
    const first = source(() => gate.promise, 'k1', 'claude-code');
    const second = source([rec('openai:gpt-6')], 'k1', 'openai');
    registerDetectionSource('claude-code', () => first);
    registerDetectionSource('openai', () => second);

    requestBackgroundCheck('claude-code', 0, T0);
    requestBackgroundCheck('openai', 0, T0);
    await settle();
    expect(first.detect).toHaveBeenCalledTimes(1);
    expect(second.detect).not.toHaveBeenCalled();

    gate.resolve([rec(OPUS)]);
    await settle();
    expect(second.detect).toHaveBeenCalledTimes(1);
    expect(getCatalogState('openai', T0).status.checkedAt).toBe(T0);
  });

  it('queues a provider once and lets a click share the check that is running', async () => {
    const gate = Promise.withResolvers<DetectedModelRecord[]>();
    const first = source(() => gate.promise, 'k1', 'claude-code');
    const second = source([rec('openai:gpt-6')], 'k1', 'openai');
    registerDetectionSource('claude-code', () => first);
    registerDetectionSource('openai', () => second);

    requestBackgroundCheck('claude-code', 0, T0);
    requestBackgroundCheck('openai', 0, T0);
    requestBackgroundCheck('openai', 0, T0);
    requestBackgroundCheck('claude-code', 0, T0);
    const click = checkProvider('claude-code', T0);
    await settle();
    expect(first.detect).toHaveBeenCalledTimes(1);

    gate.resolve([rec(OPUS)]);
    const result = await click;
    await settle();
    expect(idsOf(result.state.models)).toEqual([OPUS]);
    expect(first.detect).toHaveBeenCalledTimes(1);
    expect(second.detect).toHaveBeenCalledTimes(1);
    // One announce for the shared run, and one for the second provider.
    expect(deps.onListChanged.mock.calls.map(([provider]) => provider)).toEqual(['claude-code', 'openai']);
  });

  it('skips a queued request when a click checked that provider after the request was queued', async () => {
    const gate = Promise.withResolvers<DetectedModelRecord[]>();
    const busy = source(() => gate.promise, 'k1', 'claude-code');
    const waiting = source([rec('openai:gpt-6')], 'k1', 'openai');
    registerDetectionSource('claude-code', () => busy);
    registerDetectionSource('openai', () => waiting);

    requestBackgroundCheck('claude-code', 0, T0);
    requestBackgroundCheck('openai', 0, T0);
    await settle();
    expect(waiting.detect).not.toHaveBeenCalled();

    // A click runs at once and ends after the request was queued.
    await checkProvider('openai', T0);
    expect(waiting.detect).toHaveBeenCalledTimes(1);

    // The queue reaches the waiting request, which the click already answered.
    gate.resolve([rec(OPUS)]);
    await settle();
    expect(waiting.detect).toHaveBeenCalledTimes(1);
    expect(busy.detect).toHaveBeenCalledTimes(1);
  });

  it('queues a new request made after a click while the answered request still waits', async () => {
    const gate = Promise.withResolvers<DetectedModelRecord[]>();
    const busy = source(() => gate.promise, 'k1', 'claude-code');
    const waiting = source([rec('openai:gpt-6')], 'k1', 'openai');
    registerDetectionSource('claude-code', () => busy);
    registerDetectionSource('openai', () => waiting);

    requestBackgroundCheck('claude-code', 0, T0);
    requestBackgroundCheck('openai', 0, T0);
    await settle();
    await checkProvider('openai', T0);
    expect(waiting.detect).toHaveBeenCalledTimes(1);

    // The click answered the waiting request, so a request made now is a new one.
    requestBackgroundCheck('openai', 0, T0);
    gate.resolve([rec(OPUS)]);
    await settle();
    expect(waiting.detect).toHaveBeenCalledTimes(2);
    expect(busy.detect).toHaveBeenCalledTimes(1);
  });
});
