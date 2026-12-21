import { isDeepStrictEqual } from 'node:util';
import type { AIModel, AIProviderType } from '../types';
import { markPicked, newModelIds, updateFirstSeen } from './firstSeen';
import {
  ModelDetectionError,
  type DetectedModelRecord,
  type DetectionSource,
  type FirstSeenRecord,
  type ModelDetectionFailure,
  type ModelSourceState,
  type ModelSourceStatus,
  type SavedModelList,
} from './types';

/**
 * The shared core of provider model detection. Every provider's check calls
 * this module. It keeps, in memory and per provider: the detected list in use,
 * the record of when each model first appeared (the New tag), a status per
 * source, and the rules for when a check may run.
 *
 * Main-process code. A host (Electron main) supplies the store and the hooks
 * through `configureDetectedModelCatalog`, the same way OpenCode does.
 *
 * Two hooks tell the host that something changed, and they must stay apart:
 * `onListChanged` is for a change of the list in use and may clear the model
 * cache; `onStatusChanged` is for a status only. A cache clear makes the picker
 * read models again, a read can start a check, and a check changes the status.
 * If a status change cleared the cache, that cycle would never end.
 */

/** A saved list older than this is still served, and marked stale. */
export const SAVED_LIST_STALE_MS = 24 * 60 * 60 * 1000;

export interface ModelCatalogPersistence {
  loadAll(): { lists: SavedModelList[]; firstSeen: FirstSeenRecord[] };
  saveList(record: SavedModelList): void;
  saveFirstSeen(record: FirstSeenRecord): void;
}

export interface DetectedModelCatalogDeps {
  persistence: ModelCatalogPersistence;
  /**
   * Ids the user uses and has not hidden. They stay in the picker, marked
   * unavailable, when a tool stops listing them.
   */
  getRetainedModelIds(provider: string): string[];
  isAutoCheckEnabled(): boolean;
  /** Ids that a check found for the first time. */
  onNewModels(provider: string, rowIds: string[]): void;
  /**
   * The list in use changed. Main wires this to the registry announce. The
   * catalog never calls it for a status-only change.
   */
  onListChanged(provider: string): void;
  /** A status that Settings or the picker shows changed. It must never clear the model cache. */
  onStatusChanged(provider: string): void;
}

/** `models` null means the provider uses its built-in list. */
export interface CatalogState {
  models: DetectedModelRecord[] | null;
  status: ModelSourceStatus;
}

export interface DetectionResult {
  state: CatalogState;
  /** The list in use is not the list that was in use before. */
  changed: boolean;
}

type SourceFactory = () => DetectionSource | Promise<DetectionSource>;

interface Attempt {
  at: number;
  failure: { reason: ModelDetectionFailure; message: string } | null;
}

interface ProviderEntry {
  /** The detected list in use: the saved list read at start, or the list from the last good check. */
  list: SavedModelList | null;
  /** The copy that the store holds, as far as this run knows. It decides whether a success needs a save. */
  stored: SavedModelList | null;
  /** The last check found that `list` was saved under another cache key. */
  listIsForOtherKey: boolean;
  firstSeen: FirstSeenRecord | null;
  /** The last check or report in this run. Null before the first one. */
  lastAttempt: Attempt | null;
  checking: boolean;
}

interface BackgroundRequest {
  provider: string;
  maxAgeMs: number;
  now: number | undefined;
  /** The provider's last attempt when the request was queued (see `isAnswered`). */
  lastAttemptWhenQueued: Attempt | null;
}

// A host that never configures the catalog gets no store, no hooks and no
// automatic checks. The built-in lists then work as they did before detection.
const inertDeps: DetectedModelCatalogDeps = {
  persistence: {
    loadAll: () => ({ lists: [], firstSeen: [] }),
    saveList: () => undefined,
    saveFirstSeen: () => undefined,
  },
  getRetainedModelIds: () => [],
  isAutoCheckEnabled: () => false,
  onNewModels: () => undefined,
  onListChanged: () => undefined,
  onStatusChanged: () => undefined,
};

let deps: DetectedModelCatalogDeps = inertDeps;
const entries = new Map<string, ProviderEntry>();
const sources = new Map<string, SourceFactory>();
/** One detection per provider at a time (`runDetection`). */
const detectionsInFlight = new Map<string, Promise<DetectionResult>>();
/** One `checkProvider` per provider at a time, so callers that share a check announce once. */
const checksInFlight = new Map<string, Promise<DetectionResult>>();
/** Providers whose next `runDetection` counts as a click (`requestExplicitCheck`). */
const explicitChecks = new Set<string>();
const backgroundQueue: BackgroundRequest[] = [];
let drainingBackgroundQueue = false;

/**
 * Supply the store and the hooks, and read the saved lists into memory once.
 * Main calls this before the first window asks for models, so the first read
 * already sees the saved lists and start-up needs no announce.
 * Sources that providers registered earlier stay registered.
 */
export function configureDetectedModelCatalog(next: DetectedModelCatalogDeps): void {
  deps = next;
  entries.clear();
  const stored = callHost<ReturnType<ModelCatalogPersistence['loadAll']>>(
    'loadAll',
    { lists: [], firstSeen: [] },
    () => next.persistence.loadAll()
  );
  for (const list of stored.lists) {
    const entry = getEntry(list.provider);
    entry.list = list;
    entry.stored = list;
  }
  for (const record of stored.firstSeen) {
    getEntry(record.provider).firstSeen = record;
  }
}

/** Test-only reset of all module state, sources included. */
export function resetDetectedModelCatalogForTests(): void {
  deps = inertDeps;
  entries.clear();
  sources.clear();
  detectionsInFlight.clear();
  checksInFlight.clear();
  explicitChecks.clear();
  backgroundQueue.length = 0;
}

/** Register how to check a provider. The factory runs at every check, so it reads the current settings. */
export function registerDetectionSource(provider: string, factory: SourceFactory): void {
  sources.set(provider, factory);
}

export function hasDetectionSource(provider: string): boolean {
  return sources.has(provider);
}

/**
 * Mark the next `runDetection` for this provider as a click: it runs even when
 * auto-check is off, and the mark is used up. "Check now" sets it, then makes
 * the registry read the provider's models again.
 */
export function requestExplicitCheck(provider: string): void {
  explicitChecks.add(provider);
}

/**
 * Check one source and record the result. Never throws. Two callers for the same
 * provider share one run.
 *
 * With auto-check off, a run that is not explicit does not call the source (and
 * does not ask for its cache key): it returns the state as it is, so a cold read
 * of the models never reaches a vendor.
 *
 * Before the first check of a run, a saved list is served whatever its key,
 * because only a source can say what the key is now. This check compares the
 * keys. A saved list under another key is not served after it, so a failed
 * check then leaves the built-in list in use.
 *
 * This function does not call `onListChanged`. Its caller, usually a provider's
 * model lookup, is about to return the new models itself. `checkProvider`
 * announces.
 */
export function runDetection(
  source: DetectionSource,
  now?: number,
  options: { explicit?: boolean } = {}
): Promise<DetectionResult> {
  const { provider } = source;
  const marked = explicitChecks.delete(provider);

  const running = detectionsInFlight.get(provider);
  if (running) return running;

  const explicit = options.explicit === true || marked;
  if (!explicit && !callHost('isAutoCheckEnabled', false, () => deps.isAutoCheckEnabled())) {
    return Promise.resolve({ state: getCatalogState(provider, now), changed: false });
  }

  getEntry(provider).checking = true;
  const run = detectAndRecord(source, now).finally(() => detectionsInFlight.delete(provider));
  detectionsInFlight.set(provider, run);
  notifyStatusChanged(provider);
  return run;
}

async function detectAndRecord(
  source: DetectionSource,
  now: number | undefined
): Promise<DetectionResult> {
  const { provider } = source;
  let cacheKey: string | undefined;
  let models: DetectedModelRecord[];
  try {
    cacheKey = await source.getCacheKey();
    models = await source.detect();
  } catch (thrown) {
    return recordFailedRun(provider, cacheKey, toDetectionError(thrown), now);
  }
  getEntry(provider).checking = false;
  return recordReportedList(provider, models, { cacheKey, persist: true }, now);
}

function recordFailedRun(
  provider: string,
  cacheKey: string | undefined,
  error: ModelDetectionError,
  now: number | undefined
): DetectionResult {
  const entry = getEntry(provider);
  entry.checking = false;
  const before = servedModels(entry);
  if (cacheKey !== undefined) {
    entry.listIsForOtherKey = entry.list !== null && entry.list.cacheKey !== cacheKey;
  }
  const state = recordCheckFailure(provider, error, now);
  return { state, changed: !isDeepStrictEqual(before, state.models) };
}

/**
 * Check the provider's registered source, as a click does, and announce when
 * the list in use changed. It runs at once, even when auto-check is off.
 * With no registered source it returns the current state and changes nothing.
 */
export function checkProvider(provider: string, now?: number): Promise<DetectionResult> {
  const factory = sources.get(provider);
  if (!factory) return Promise.resolve({ state: getCatalogState(provider, now), changed: false });

  const running = checksInFlight.get(provider);
  if (running) return running;

  const run = checkWithFactory(provider, factory, now).finally(() => checksInFlight.delete(provider));
  checksInFlight.set(provider, run);
  return run;
}

async function checkWithFactory(
  provider: string,
  factory: SourceFactory,
  now: number | undefined
): Promise<DetectionResult> {
  let source: DetectionSource;
  try {
    source = await factory();
  } catch (thrown) {
    return { state: recordCheckFailure(provider, toDetectionError(thrown), now), changed: false };
  }
  const result = await runDetection(source, now, { explicit: true });
  if (result.changed) {
    callHost('onListChanged', undefined, () => deps.onListChanged(provider));
  }
  return result;
}

/**
 * Ask for a check without waiting for it. It does nothing when auto-check is
 * off, when the provider has no source, when a check for it runs, when a
 * request for it waits that no attempt has answered yet, or when its last
 * attempt (success or failure) is younger than `maxAgeMs`. Background checks
 * for different providers run one after another. A request that waits in the
 * queue is answered, and dropped at its turn, when an attempt for its provider
 * ended after the request was queued, a click for example.
 */
export function requestBackgroundCheck(provider: string, maxAgeMs: number, now?: number): void {
  if (backgroundQueue.some((request) => request.provider === provider && !isAnswered(request))) {
    return;
  }
  if (!isBackgroundCheckDue(provider, maxAgeMs, now)) return;
  backgroundQueue.push({ provider, maxAgeMs, now, lastAttemptWhenQueued: lastAttemptOf(provider) });
  void drainBackgroundQueue();
}

function isBackgroundCheckDue(provider: string, maxAgeMs: number, now: number | undefined): boolean {
  if (!callHost('isAutoCheckEnabled', false, () => deps.isAutoCheckEnabled())) return false;
  if (!sources.has(provider)) return false;
  if (detectionsInFlight.has(provider) || checksInFlight.has(provider)) return false;
  const lastAttempt = lastAttemptOf(provider);
  return !lastAttempt || (now ?? Date.now()) - lastAttempt.at >= maxAgeMs;
}

// One loop takes the queued checks in turn. The conditions are tested again at
// each turn: a setting change may have made a request pointless. So may a
// click, which answers the request (see `isAnswered`).
async function drainBackgroundQueue(): Promise<void> {
  if (drainingBackgroundQueue) return;
  drainingBackgroundQueue = true;
  try {
    for (let request = backgroundQueue.shift(); request; request = backgroundQueue.shift()) {
      const answered = isAnswered(request);
      if (!answered && isBackgroundCheckDue(request.provider, request.maxAgeMs, request.now)) {
        await checkProvider(request.provider, request.now);
      }
    }
  } finally {
    drainingBackgroundQueue = false;
  }
}

/**
 * Record a list that a provider reported by itself (a Copilot reply, an OpenCode
 * refresh) or that a check found. `persist: false` keeps the list out of the
 * store, for a provider that saves its own. Returns whether the list in use
 * changed; the caller decides whether to announce.
 */
export function recordReportedList(
  provider: string,
  models: DetectedModelRecord[],
  options: { cacheKey: string; persist: boolean },
  now?: number
): DetectionResult {
  const at = now ?? Date.now();
  const entry = getEntry(provider);
  const before = servedModels(entry);

  // The store gets the list only when something changed, plus once every 24 h so
  // that its refreshedAt stays true to the data.
  const list: SavedModelList = { version: 1, provider, cacheKey: options.cacheKey, refreshedAt: at, models };
  const { stored } = entry;
  const needsSave =
    options.persist &&
    (stored === null ||
      stored.cacheKey !== list.cacheKey ||
      at - stored.refreshedAt > SAVED_LIST_STALE_MS ||
      !isDeepStrictEqual(stored.models, models));
  entry.list = list;
  entry.listIsForOtherKey = false;
  if (needsSave) {
    entry.stored = list;
    callHost('saveList', undefined, () => deps.persistence.saveList(list));
  }

  const seen = updateFirstSeen(entry.firstSeen, provider, models, at);
  if (!isDeepStrictEqual(entry.firstSeen, seen.record)) {
    entry.firstSeen = seen.record;
    callHost('saveFirstSeen', undefined, () => deps.persistence.saveFirstSeen(seen.record));
  }

  entry.lastAttempt = { at, failure: null };
  if (seen.addedIds.length > 0) {
    callHost('onNewModels', undefined, () => deps.onNewModels(provider, seen.addedIds));
  }
  notifyStatusChanged(provider);
  return { state: buildState(provider, entry, at), changed: !isDeepStrictEqual(before, models) };
}

/** Record a failed check. The list in use stays; only the status changes. */
export function recordCheckFailure(
  provider: string,
  error: ModelDetectionError,
  now?: number
): CatalogState {
  const at = now ?? Date.now();
  const entry = getEntry(provider);
  entry.lastAttempt = { at, failure: { reason: error.reason, message: error.message } };
  notifyStatusChanged(provider);
  return buildState(provider, entry, at);
}

export function getCatalogState(provider: string, now: number = Date.now()): CatalogState {
  return buildState(provider, entries.get(provider) ?? newEntry(), now);
}

/** The user picked a model. This clears its New tag when it had one. */
export function markModelPicked(provider: string, rowId: string): void {
  const entry = entries.get(provider);
  if (!entry?.firstSeen) return;
  const now = Date.now();
  if (!newModelIds(entry.firstSeen, now).includes(rowId)) return;

  const before = currentNewIds(entry, now);
  const record = markPicked(entry.firstSeen, rowId);
  entry.firstSeen = record;
  callHost('saveFirstSeen', undefined, () => deps.persistence.saveFirstSeen(record));
  if (!isDeepStrictEqual(before, currentNewIds(entry, now))) notifyStatusChanged(provider);
}

/** The status of every source that is registered or has a recorded state. */
export function getModelSourceStatuses(): ModelSourceStatus[] {
  const now = Date.now();
  const providers = new Set([...sources.keys(), ...entries.keys()]);
  return [...providers].map((provider) => getCatalogState(provider, now).status);
}

/**
 * Put the New tag on the rows that are new, and bring back the models that the
 * user uses but the tool no longer lists, marked unavailable. Both apply only
 * while a detected list is in use. With the built-in list, rows pass unchanged.
 */
export function decorateCatalogRows(provider: string, rows: AIModel[], now: number = Date.now()): AIModel[] {
  const entry = entries.get(provider);
  if (!entry || servedList(entry) === null) return rows;

  const newIds = new Set(currentNewIds(entry, now));
  const decorated =
    newIds.size > 0
      ? rows.map((row) => (newIds.has(row.id) ? { ...row, isNew: true } : row))
      : rows;

  const present = new Set(rows.map((row) => row.id));
  const names = entry.firstSeen?.names ?? {};
  const retained = callHost<string[]>('getRetainedModelIds', [], () => deps.getRetainedModelIds(provider));
  const missing = [...new Set(retained)]
    .filter((id) => !present.has(id))
    .map((id) => ({
      id,
      name: names[id] ?? id,
      provider: provider as AIProviderType,
      unavailable: true,
    }));
  return missing.length > 0 ? [...decorated, ...missing] : decorated;
}

function newEntry(): ProviderEntry {
  return {
    list: null,
    stored: null,
    listIsForOtherKey: false,
    firstSeen: null,
    lastAttempt: null,
    checking: false,
  };
}

function getEntry(provider: string): ProviderEntry {
  let entry = entries.get(provider);
  if (!entry) {
    entry = newEntry();
    entries.set(provider, entry);
  }
  return entry;
}

function lastAttemptOf(provider: string): Attempt | null {
  return entries.get(provider)?.lastAttempt ?? null;
}

// True when an attempt for the provider ended after the request was queued.
// Every attempt makes a new record, so a last attempt that differs from the one
// seen at queue time says so. The clock plays no part: a tie or an explicit
// `now` cannot change the answer.
function isAnswered(request: BackgroundRequest): boolean {
  return lastAttemptOf(request.provider) !== request.lastAttemptWhenQueued;
}

/** The detected list that the picker gets, or null for the built-in list. */
function servedList(entry: ProviderEntry): SavedModelList | null {
  return entry.listIsForOtherKey ? null : entry.list;
}

function servedModels(entry: ProviderEntry): DetectedModelRecord[] | null {
  return servedList(entry)?.models ?? null;
}

/** New ids that the list in use carries. An id that the list lacks has no row to tag and is not news. */
function currentNewIds(entry: ProviderEntry, now: number): string[] {
  const list = servedList(entry);
  if (!list) return [];
  const offered = new Set(list.models.map((model) => model.rowId));
  return newModelIds(entry.firstSeen, now).filter((rowId) => offered.has(rowId));
}

function buildState(provider: string, entry: ProviderEntry, now: number): CatalogState {
  const list = servedList(entry);
  const newIds = currentNewIds(entry, now);
  const attempt = entry.lastAttempt;

  let state: ModelSourceState;
  if (attempt?.failure) state = attempt.failure.reason;
  else if (attempt) state = newIds.length > 0 ? 'new-models' : 'up-to-date';
  else state = list ? 'saved-list' : 'built-in';

  const origin = list === null ? 'built-in' : attempt && !attempt.failure ? 'fresh' : 'saved';
  return {
    models: list?.models ?? null,
    status: {
      provider,
      state,
      origin,
      checking: entry.checking,
      checkedAt: attempt?.at ?? null,
      refreshedAt: list?.refreshedAt ?? null,
      modelCount: list?.models.length ?? 0,
      newModelIds: newIds,
      stale: list !== null && now - list.refreshedAt > SAVED_LIST_STALE_MS,
      ...(attempt?.failure ? { message: attempt.failure.message } : {}),
    },
  };
}

function toDetectionError(thrown: unknown): ModelDetectionError {
  if (thrown instanceof ModelDetectionError) return thrown;
  return new ModelDetectionError('check-failed', thrown instanceof Error ? thrown.message : String(thrown));
}

function notifyStatusChanged(provider: string): void {
  callHost('onStatusChanged', undefined, () => deps.onStatusChanged(provider));
}

/** Call into the host. A host that throws must not break a check or a picker read. */
function callHost<T>(label: string, fallback: T, call: () => T): T {
  try {
    return call();
  } catch (error) {
    console.error(`[DetectedModelCatalog] ${label} failed:`, error);
    return fallback;
  }
}
