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

// A run sets a 60-second timer (the deadline), but the sources here answer at once and the timer
// never fires, so one macrotask lets every pending promise step finish.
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

  it('treats a first-seen record with no ids as no baseline', async () => {
    const empty: FirstSeenRecord = { version: 1, provider: 'claude-code', firstSeen: {}, picked: [], names: {} };
    configure({ firstSeen: [empty] });
    const { state } = await runDetection(source([rec(OPUS), rec(MYTHOS)]), T0);
    expect(state.status.newModelIds).toEqual([]);
    expect(deps.onNewModels).not.toHaveBeenCalled();
    expect(deps.persistence.saveFirstSeen).toHaveBeenCalledWith(
      expect.objectContaining({ firstSeen: { [OPUS]: 0, [MYTHOS]: 0 } })
    );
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

  it('saves again at the next run when a save threw, because the store holds no copy of the list', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    deps.persistence.saveList.mockImplementationOnce(() => {
      throw new Error('The disk is full');
    });
    const same = source([rec(OPUS)]);

    // The save throws. The list is in use all the same.
    const first = await runDetection(same, T0);
    expect(idsOf(first.state.models)).toEqual([OPUS]);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(1);

    // Nothing changed, but the store has no copy, so the list is saved again.
    await runDetection(same, T0 + 1);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(2);

    // That save worked, so the run after it saves nothing.
    await runDetection(same, T0 + 2);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(2);
    expect(consoleError).toHaveBeenCalledTimes(1);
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

  it('drops keys that are undefined, so a list equals its saved copy', async () => {
    // The store is JSON, so the saved copy has no key for an absent field.
    configure({ lists: [saved([rec(OPUS)])] });
    const withUndefined = { ...rec(OPUS), description: undefined, resolvedModel: undefined };
    const { state, changed } = await runDetection(source([withUndefined]), T0);
    expect(changed).toBe(false);
    expect(deps.persistence.saveList).not.toHaveBeenCalled();
    expect(state.models).toStrictEqual([rec(OPUS)]);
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

  it('checks a second address after the first one ends, and each caller gets its own list', async () => {
    let answer!: (models: DetectedModelRecord[]) => void;
    const pending = new Promise<DetectedModelRecord[]>((resolve) => { answer = resolve; });
    const one = { ...source(() => pending, 'one'), scope: 'one' };
    const two = { ...source([rec(OPUS_5)], 'two'), scope: 'two' };

    const first = runDetection(one, T0);
    const second = runDetection(two, T0);
    const joined = runDetection(two, T0);
    await settle();
    expect(two.detect).not.toHaveBeenCalled();
    answer([rec(OPUS)]);

    expect(idsOf((await first).state.models)).toEqual([OPUS]);
    expect(idsOf((await second).state.models)).toEqual([OPUS_5]);
    expect(await joined).toBe(await second);
    expect(two.detect).toHaveBeenCalledTimes(1);
  });

  it('keeps a click on a second address while the first one runs with auto-check off', async () => {
    configure({ autoCheck: false });
    const one = { ...source([rec(OPUS)], 'one'), scope: 'one' };
    const two = { ...source([rec(OPUS_5)], 'two'), scope: 'two' };

    const first = runDetection(one, T0, { explicit: true });
    requestExplicitCheck('claude-code');
    const second = runDetection(two, T0);

    await first;
    expect(idsOf((await second).state.models)).toEqual([OPUS_5]);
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

describe('lists that cannot be used', () => {
  const NOT_READABLE = 'The tool returned models in a format the app cannot read';
  const NO_MODELS = 'The tool listed no models';
  const asList = (value: unknown) => value as DetectedModelRecord[];

  it.each([
    ['something that is not an array', null],
    ['a string', 'claude-code:opus'],
    ['an array with a null item', [rec(OPUS), null]],
    ['a record whose rowId is not a string', [{ ...rec(OPUS), rowId: 7 }]],
  ])('records %s as check-failed and changes nothing else', async (_name, bad) => {
    configure({ lists: [saved([rec(OPUS)])] });
    const { state, changed } = await runDetection(source(() => Promise.resolve(asList(bad))), T0);
    expect(state.status).toMatchObject({
      state: 'check-failed',
      message: NOT_READABLE,
      origin: 'saved',
      checking: false,
      checkedAt: T0,
    });
    expect(idsOf(state.models)).toEqual([OPUS]);
    expect(changed).toBe(false);
    expect(deps.persistence.saveList).not.toHaveBeenCalled();
    expect(deps.persistence.saveFirstSeen).not.toHaveBeenCalled();
    expect(deps.onNewModels).not.toHaveBeenCalled();
    // One status call when the check starts and one when it ends.
    expect(deps.onStatusChanged).toHaveBeenCalledTimes(2);
    // Every reader still works.
    expect(getModelSourceStatuses()).toHaveLength(1);
    expect(decorateCatalogRows('claude-code', [row(OPUS)], T0)).toEqual([row(OPUS)]);
  });

  it('records a bad list as an attempt, so the age rule holds the next background check back', async () => {
    const s = source(() => Promise.resolve(asList(null)));
    registerDetectionSource('claude-code', () => s);
    const { state } = await checkProvider('claude-code', T0);
    expect(state.status.state).toBe('check-failed');
    expect(deps.onListChanged).not.toHaveBeenCalled();

    requestBackgroundCheck('claude-code', HOUR, T0 + 1);
    await settle();
    expect(s.detect).toHaveBeenCalledTimes(1);
  });

  it('records an error from the record step as check-failed and changes no state', async () => {
    configure({ lists: [saved([rec(OPUS)])] });
    const unreadable = {
      rowId: 'claude-code:x',
      model: 'x',
      get displayName(): string {
        throw new Error('cannot read this record');
      },
    };
    const { state, changed } = await runDetection(source([unreadable]), T0);
    expect(state.status).toMatchObject({
      state: 'check-failed',
      message: 'cannot read this record',
      origin: 'saved',
    });
    expect(idsOf(state.models)).toEqual([OPUS]);
    expect(changed).toBe(false);
    expect(deps.persistence.saveList).not.toHaveBeenCalled();
    expect(deps.persistence.saveFirstSeen).not.toHaveBeenCalled();
  });

  it('records a bad or empty list that a provider reports by itself as check-failed', () => {
    for (const [bad, message] of [
      [null, NOT_READABLE],
      [[], NO_MODELS],
    ] as const) {
      const { state, changed } = recordReportedList(
        'copilot-cli',
        asList(bad),
        { cacheKey: 'bin', persist: false },
        T0
      );
      expect(state.status).toMatchObject({ state: 'check-failed', message, origin: 'built-in', checkedAt: T0 });
      expect(changed).toBe(false);
    }
    expect(deps.persistence.saveFirstSeen).not.toHaveBeenCalled();
    expect(deps.onNewModels).not.toHaveBeenCalled();
  });

  it('treats an empty list as check-failed, and the next real list is still the silent baseline', async () => {
    const empty = await runDetection(source([]), T0);
    expect(empty.state.status).toMatchObject({
      state: 'check-failed',
      message: NO_MODELS,
      origin: 'built-in',
      checkedAt: T0,
    });
    expect(empty.state.models).toBeNull();
    expect(empty.changed).toBe(false);
    expect(deps.persistence.saveList).not.toHaveBeenCalled();
    expect(deps.persistence.saveFirstSeen).not.toHaveBeenCalled();

    const real = await runDetection(source([rec(OPUS), rec(MYTHOS)]), T0 + 1);
    expect(real.state.status).toMatchObject({ state: 'up-to-date', newModelIds: [] });
    expect(deps.onNewModels).not.toHaveBeenCalled();
    expect(deps.persistence.saveFirstSeen).toHaveBeenCalledWith(
      expect.objectContaining({ firstSeen: { [OPUS]: 0, [MYTHOS]: 0 } })
    );
  });

  it('keeps the good list in use when a later list is empty', async () => {
    await runDetection(source([rec(OPUS)]), T0);
    const { state, changed } = await runDetection(source([]), T0 + 1);
    expect(state.status).toMatchObject({
      state: 'check-failed',
      message: NO_MODELS,
      origin: 'saved',
      refreshedAt: T0,
    });
    expect(idsOf(state.models)).toEqual([OPUS]);
    expect(changed).toBe(false);
    expect(deps.persistence.saveList).toHaveBeenCalledTimes(1);
    expect(deps.persistence.saveFirstSeen).toHaveBeenCalledTimes(1);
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

  it('lets a mark work for 30 seconds and no longer', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    configure({ autoCheck: false });
    const s = source([rec(OPUS)]);

    requestExplicitCheck('claude-code');
    vi.setSystemTime(T0 + 30_000);
    await runDetection(s, T0 + 30_000);
    expect(s.detect).toHaveBeenCalledTimes(1);

    // A mark that nobody used must not start a vendor check later.
    requestExplicitCheck('claude-code');
    vi.setSystemTime(T0 + 60_001);
    await runDetection(s, T0 + 60_001);
    expect(s.detect).toHaveBeenCalledTimes(1);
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
    // One call when the check starts, one when the run of the source starts, and one when it ends.
    expect(deps.onStatusChanged).toHaveBeenCalledTimes(3);
    expect(deps.onListChanged).not.toHaveBeenCalled();
  });

  // `checkProvider` builds the source first, and a build can take seconds. The check
  // is on from its first step, so a caller that asks "does a check run?" sees it.
  it('reports checking while a source factory runs, and not after the factory fails', async () => {
    // What each announcement said about `checking`, read at the moment it was made.
    const announced: boolean[] = [];
    deps.onStatusChanged.mockImplementation((provider) => {
      announced.push(getCatalogState(provider).status.checking);
    });
    const gate = Promise.withResolvers<DetectionSource>();
    registerDetectionSource('claude-code', () => gate.promise);

    const click = checkProvider('claude-code', T0);
    await settle();
    // The factory has not answered, so the run of the source has not started.
    expect(getCatalogState('claude-code', T0).status.checking).toBe(true);
    expect(announced).toEqual([true]);

    gate.reject(new Error('no settings'));
    const { state } = await click;
    expect(state.status).toMatchObject({ state: 'check-failed', message: 'no settings', checking: false });
    expect(announced).toEqual([true, false]);
  });

  it('ends checking when a check that waited for its factory succeeds', async () => {
    const gate = Promise.withResolvers<DetectionSource>();
    registerDetectionSource('claude-code', () => gate.promise);

    const click = checkProvider('claude-code', T0);
    await settle();
    gate.resolve(source([rec(OPUS)]));
    const { state } = await click;
    expect(state.status).toMatchObject({ state: 'up-to-date', checking: false });
  });

  // The flag is set before the factory is called. A factory that throws before its first
  // wait clears it in the same step, so a flag set after the call would stay on for good.
  it('ends checking when a source factory throws at once', async () => {
    registerDetectionSource('claude-code', () => {
      throw new Error('no settings');
    });
    const { state } = await checkProvider('claude-code', T0);
    expect(state.status).toMatchObject({ state: 'check-failed', message: 'no settings' });
    // The state that the check returned is a copy from the moment of the failure. Read the live one.
    expect(getCatalogState('claude-code', T0).status.checking).toBe(false);
  });

  // `runDetection` reads the provider of its source, so a source that is not there would
  // throw past the guard of the factory, and `checking` would stay on until the next check.
  it('records a failure, and ends checking, when a source factory returns no source', async () => {
    const announced: boolean[] = [];
    deps.onStatusChanged.mockImplementation((provider) => {
      announced.push(getCatalogState(provider).status.checking);
    });
    // The type forbids it. A factory of an extension can still do it.
    registerDetectionSource('claude-code', () => undefined as never);

    const { state, changed } = await checkProvider('claude-code', T0);
    expect(changed).toBe(false);
    expect(state.status).toMatchObject({ state: 'check-failed', message: expect.stringContaining('no source') });
    expect(getCatalogState('claude-code', T0).status.checking).toBe(false);
    expect(announced.at(-1)).toBe(false);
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

  it('keeps the queue going when one request throws', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const next = source([rec('openai:gpt-6')], 'k1', 'openai');
    // A source whose provider cannot be read makes the check itself throw, past the guard of the
    // factory. A factory that returns nothing no longer does: the check records a failure for it.
    registerDetectionSource('claude-code', () => ({
      get provider(): string {
        throw new Error('the source cannot be read');
      },
      getCacheKey: () => 'k1',
      detect: async () => [],
    }));
    registerDetectionSource('openai', () => next);

    requestBackgroundCheck('claude-code', 0, T0);
    requestBackgroundCheck('openai', 0, T0);
    await settle();
    expect(next.detect).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('claude-code'), expect.any(Error));
  });
});

describe('a run that never ends', () => {
  const hang = () => new Promise<DetectedModelRecord[]>(() => undefined);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(T0);
  });

  it('fails the run after 60 seconds, then lets the next provider run', async () => {
    const stuck = source(hang, 'k1', 'claude-code');
    const next = source([rec('openai:gpt-6')], 'k1', 'openai');
    registerDetectionSource('claude-code', () => stuck);
    registerDetectionSource('openai', () => next);

    requestBackgroundCheck('claude-code', 0);
    requestBackgroundCheck('openai', 0);
    await settle();
    expect(stuck.detect).toHaveBeenCalledTimes(1);
    expect(getCatalogState('claude-code').status.checking).toBe(true);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(getCatalogState('claude-code').status.checking).toBe(true);
    expect(next.detect).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(getCatalogState('claude-code').status).toMatchObject({
      state: 'check-failed',
      message: 'The check did not finish within 60 seconds',
      checking: false,
      checkedAt: T0 + 60_000,
    });
    expect(next.detect).toHaveBeenCalledTimes(1);
  });

  it('cuts off a cache key that never arrives in the same 60 seconds', async () => {
    const noKey = { ...source([rec(OPUS)]), getCacheKey: () => new Promise<string>(() => undefined) };
    const run = runDetection(noKey, T0);
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    const { state } = await run;
    expect(noKey.detect).not.toHaveBeenCalled();
    expect(state.status).toMatchObject({
      state: 'check-failed',
      message: 'The check did not finish within 60 seconds',
      checking: false,
    });
  });

  it('starts a new run after the cut-off instead of joining the dead one', async () => {
    let calls = 0;
    const s = source(() => (calls++ === 0 ? hang() : Promise.resolve([rec(OPUS)])));
    registerDetectionSource('claude-code', () => s);

    void checkProvider('claude-code');
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();

    const second = checkProvider('claude-code');
    await settle();
    expect(s.detect).toHaveBeenCalledTimes(2);
    expect(idsOf((await second).state.models)).toEqual([OPUS]);
  });

  it('holds one timer while a run is open and none after it ends, whichever way it ends', async () => {
    const gate = Promise.withResolvers<DetectedModelRecord[]>();
    const run = runDetection(source(() => gate.promise), T0);
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    gate.resolve([rec(OPUS)]);
    await run;
    expect(vi.getTimerCount()).toBe(0);

    await runDetection(source(new Error('boom')), T0 + 1);
    expect(vi.getTimerCount()).toBe(0);
    await runDetection(source(() => Promise.resolve(null as never)), T0 + 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts off a source factory that never resolves, then lets the next provider run', async () => {
    let calls = 0;
    const factory = vi.fn(() =>
      calls++ === 0 ? new Promise<DetectionSource>(() => undefined) : source([rec(OPUS)])
    );
    const next = source([rec('openai:gpt-6')], 'k1', 'openai');
    registerDetectionSource('claude-code', factory);
    registerDetectionSource('openai', () => next);

    requestBackgroundCheck('claude-code', 0);
    requestBackgroundCheck('openai', 0);
    await settle();
    expect(factory).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(next.detect).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(getCatalogState('claude-code').status).toMatchObject({
      state: 'check-failed',
      message: 'The check did not finish within 60 seconds',
      checkedAt: T0 + 60_000,
    });
    expect(next.detect).toHaveBeenCalledTimes(1);

    // The provider is free again: a click calls the factory a second time.
    const again = await checkProvider('claude-code');
    expect(factory).toHaveBeenCalledTimes(2);
    expect(idsOf(again.state.models)).toEqual([OPUS]);
  });

  it('holds one timer while a factory is pending and none after it ends, whichever way it ends', async () => {
    const gate = Promise.withResolvers<DetectionSource>();
    registerDetectionSource('claude-code', () => gate.promise);
    const click = checkProvider('claude-code', T0);
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    gate.resolve(source([rec(OPUS)]));
    await click;
    expect(vi.getTimerCount()).toBe(0);

    registerDetectionSource('claude-code', () => {
      throw new Error('no settings');
    });
    await checkProvider('claude-code', T0 + 1);
    expect(vi.getTimerCount()).toBe(0);

    registerDetectionSource('claude-code', () => Promise.reject(new Error('no settings')));
    await checkProvider('claude-code', T0 + 2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
