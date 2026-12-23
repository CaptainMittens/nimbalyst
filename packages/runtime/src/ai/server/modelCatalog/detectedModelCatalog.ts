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
  type SavedModelScan,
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

/**
 * A mark from `requestExplicitCheck` works for this long. A mark that nobody
 * used must not start a vendor check later.
 */
const EXPLICIT_MARK_MS = 30_000;

/**
 * A run, or a source factory, that has not ended after this long counts as
 * failed, so one stuck source cannot hold its provider or the queue. It is
 * longer than every source's own limit (Claude 20 s, Codex 15 s, agy 10 s).
 */
export const RUN_TIMEOUT_MS = 60_000;

export interface ModelCatalogPersistence {
  loadAll(): { lists: SavedModelList[]; firstSeen: FirstSeenRecord[] };
  saveList(record: SavedModelList): void;
  saveFirstSeen(record: FirstSeenRecord): void;
  /** A host without these two forgets the Settings scans at a restart. */
  loadScans?(): SavedModelScan[];
  saveScan?(record: SavedModelScan): void;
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
  /** The cache key that the last check read, also when the check then failed. Null before the first one. */
  lastKey: string | null;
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
/** Settings scans by scope. */
const scans = new Map<string, SavedModelScan>();
const sources = new Map<string, SourceFactory>();
/** One detection per provider at a time (`runDetection`). */
const detectionsInFlight = new Map<string, { scope: string | undefined; run: Promise<DetectionResult> }>();
/** One `checkProvider` per provider at a time, so callers that share a check announce once. */
const checksInFlight = new Map<string, Promise<DetectionResult>>();
/**
 * Providers whose next `runDetection` counts as a click, and when the click
 * came (`requestExplicitCheck`).
 */
const explicitChecks = new Map<string, number>();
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
  scans.clear();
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
  for (const scan of callHost<SavedModelScan[]>('loadScans', [], () => next.persistence.loadScans?.() ?? [])) {
    scans.set(scan.scope, scan);
  }
}

/** Test-only reset of all module state, sources included. */
export function resetDetectedModelCatalogForTests(): void {
  deps = inertDeps;
  entries.clear();
  scans.clear();
  sources.clear();
  detectionsInFlight.clear();
  checksInFlight.clear();
  explicitChecks.clear();
  backgroundQueue.length = 0;
  drainingBackgroundQueue = false;
}

/** Register how to check a provider. The factory runs at every check, so it reads the current settings. */
export function registerDetectionSource(provider: string, factory: SourceFactory): void {
  sources.set(provider, factory);
}

/**
 * Tell the host that a provider can be checked from now on. Use it for a source that
 * starts while the app runs: with auto-check off no check follows, so nothing else
 * would tell a page that is open.
 */
export function announceSourceReady(provider: string): void {
  notifyStatusChanged(provider);
}

export function hasDetectionSource(provider: string): boolean {
  return sources.has(provider);
}

/**
 * Mark the next `runDetection` for this provider as a click: it runs even when
 * auto-check is off, and the mark is used up. "Check now" sets it, then makes
 * the registry read the provider's models again. The mark lasts 30 seconds. If
 * the read never reaches `runDetection`, a later ordinary read must not use it.
 * The age of a mark comes from the wall clock, not from a `now` argument.
 */
export function requestExplicitCheck(provider: string): void {
  explicitChecks.set(provider, Date.now());
}

/**
 * Check one source and record the result. Never throws. Two callers for the same
 * provider share one run, unless their sources have different scopes: then the
 * second check starts when the first one ends. A run that has not ended after
 * 60 seconds counts as `check-failed`, so one stuck source cannot hold its provider.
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
  const markedAt = explicitChecks.get(provider);
  explicitChecks.delete(provider);
  const marked = markedAt !== undefined && Date.now() - markedAt <= EXPLICIT_MARK_MS;

  const explicit = options.explicit === true || marked;
  const running = detectionsInFlight.get(provider);
  if (running) {
    if (running.scope === source.scope) return running.run;
    return running.run.then(() => runDetection(source, now, { explicit }));
  }

  if (!explicit && !callHost('isAutoCheckEnabled', false, () => deps.isAutoCheckEnabled())) {
    return Promise.resolve({ state: getCatalogState(provider, now), changed: false });
  }

  getEntry(provider).checking = true;
  const run = detectAndRecord(source, now).finally(() => detectionsInFlight.delete(provider));
  detectionsInFlight.set(provider, { scope: source.scope, run });
  notifyStatusChanged(provider);
  return run;
}

async function detectAndRecord(
  source: DetectionSource,
  now: number | undefined
): Promise<DetectionResult> {
  const { provider } = source;
  const deadline = startDeadline(RUN_TIMEOUT_MS);
  let cacheKey: string | undefined;
  try {
    cacheKey = await Promise.race([source.getCacheKey(), deadline.expired]);
    const models = await Promise.race([source.detect(), deadline.expired]);
    getEntry(provider).checking = false;
    return recordReportedList(provider, models, { cacheKey, persist: true }, now);
  } catch (thrown) {
    return recordFailedRun(provider, cacheKey, toDetectionError(thrown), now);
  } finally {
    deadline.clear();
  }
}

/**
 * A promise that fails after `ms`, and a way to stop its timer. One deadline
 * covers the cache key and the detection together. Every path of a run calls
 * `clear`. A late answer from a source that was cut off is dropped.
 */
function startDeadline(ms: number): { expired: Promise<never>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    const message = `The check did not finish within ${ms / 1000} seconds`;
    timer = setTimeout(() => reject(new ModelDetectionError('check-failed', message)), ms);
  });
  return { expired, clear: () => clearTimeout(timer) };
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
    entry.lastKey = cacheKey;
    entry.listIsForOtherKey = entry.list !== null && entry.list.cacheKey !== cacheKey;
  }
  const state = recordCheckFailure(provider, error, now);
  return { state, changed: !isDeepStrictEqual(before, state.models) };
}

/**
 * Check the provider's registered source, as a click does, and announce when
 * the list in use changed. It runs at once, even when auto-check is off.
 * With no registered source it returns the current state and changes nothing.
 * A source factory that has not answered after 60 seconds counts as
 * `check-failed`, as a run does.
 *
 * The check counts as running (`checking`) from its first step, so also while
 * the factory builds the source, which can take seconds. A caller that joins the
 * check starts nothing and changes nothing.
 */
export function checkProvider(provider: string, now?: number): Promise<DetectionResult> {
  const factory = sources.get(provider);
  if (!factory) return Promise.resolve({ state: getCatalogState(provider, now), changed: false });

  const running = checksInFlight.get(provider);
  if (running) return running;

  // Set before the factory is called: a factory that throws at once clears it again in its catch path.
  getEntry(provider).checking = true;
  notifyStatusChanged(provider);
  const run = checkWithFactory(provider, factory, now).finally(() => checksInFlight.delete(provider));
  checksInFlight.set(provider, run);
  return run;
}

async function checkWithFactory(
  provider: string,
  factory: SourceFactory,
  now: number | undefined
): Promise<DetectionResult> {
  // The factory has its own deadline. The run that follows starts another one.
  const deadline = startDeadline(RUN_TIMEOUT_MS);
  let source: DetectionSource;
  try {
    source = await Promise.race([factory(), deadline.expired]);
    // A factory that returns nothing has failed. `runDetection` would throw past this guard.
    if (!source) throw new ModelDetectionError('check-failed', 'The provider returned no source to check its models');
  } catch (thrown) {
    // No run follows, and `checkProvider` set `checking`. Clear it before the failure is
    // announced, so the announcement says that the check is over.
    getEntry(provider).checking = false;
    return { state: recordCheckFailure(provider, toDetectionError(thrown), now), changed: false };
  } finally {
    deadline.clear();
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
      // One request that throws must not stop the requests behind it.
      try {
        const answered = isAnswered(request);
        if (!answered && isBackgroundCheckDue(request.provider, request.maxAgeMs, request.now)) {
          await checkProvider(request.provider, request.now);
        }
      } catch (thrown) {
        const label = `[DetectedModelCatalog] background check for ${request.provider} failed:`;
        console.error(label, thrown);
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
 *
 * A list that is not an array of records with a string `rowId`, and a list with
 * no models, is a failed check: the list in use stays, nothing is saved, and the
 * attempt is recorded. Nothing changes before that test. Keys with the value
 * `undefined` are dropped from each record, as the JSON store drops them, so a
 * list equals its saved copy.
 */
export function recordReportedList(
  provider: string,
  models: DetectedModelRecord[],
  options: { cacheKey: string; persist: boolean },
  now?: number
): DetectionResult {
  const problem = listProblem(models);
  if (problem) return recordFailedRun(provider, options.cacheKey, problem, now);

  const at = now ?? Date.now();
  const entry = getEntry(provider);
  const before = servedModels(entry);
  // Everything that can throw runs before the first change of state.
  const records = models.map(withoutUndefined);
  const seen = updateFirstSeen(entry.firstSeen, provider, records, at);

  // The store gets the list only when something changed, plus once every 24 h so
  // that its refreshedAt stays true to the data.
  const list: SavedModelList = {
    version: 1,
    provider,
    cacheKey: options.cacheKey,
    refreshedAt: at,
    models: records,
  };
  const { stored } = entry;
  const needsSave =
    options.persist &&
    (stored === null ||
      stored.cacheKey !== list.cacheKey ||
      at - stored.refreshedAt > SAVED_LIST_STALE_MS ||
      !isDeepStrictEqual(stored.models, records));
  entry.list = list;
  entry.listIsForOtherKey = false;
  entry.lastKey = options.cacheKey;
  if (needsSave) {
    const saved = callHost('saveList', false, () => {
      deps.persistence.saveList(list);
      return true;
    });
    // A save that threw leaves `stored` as it was, so the next run saves the list again.
    if (saved) entry.stored = list;
  }

  if (!isDeepStrictEqual(entry.firstSeen, seen.record)) {
    entry.firstSeen = seen.record;
    callHost('saveFirstSeen', undefined, () => deps.persistence.saveFirstSeen(seen.record));
  }

  entry.lastAttempt = { at, failure: null };
  if (seen.addedIds.length > 0) {
    callHost('onNewModels', undefined, () => deps.onNewModels(provider, seen.addedIds));
  }
  notifyStatusChanged(provider);
  return { state: buildState(provider, entry, at), changed: !isDeepStrictEqual(before, records) };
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

/** Keep what a Settings scan found, so that a restart does not lose it. */
export function recordScan(scan: Omit<SavedModelScan, 'version' | 'cacheKey'>): void {
  const record: SavedModelScan = { version: 1, ...scan, cacheKey: currentKey(scan.provider) };
  scans.set(scan.scope, record);
  callHost('saveScan', undefined, () => deps.persistence.saveScan?.(record));
}

/** The last scan of this scope, or undefined when a check found another install or login since then. */
export function getRecordedScan(scope: string): SavedModelScan | undefined {
  const scan = scans.get(scope);
  if (!scan) return undefined;
  const key = currentKey(scan.provider);
  return key === null || scan.cacheKey === null || key === scan.cacheKey ? scan : undefined;
}

/** The key of the last check, else of the saved list. Null when neither exists. */
function currentKey(provider: string): string | null {
  const entry = entries.get(provider);
  return entry?.lastKey ?? entry?.list?.cacheKey ?? null;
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
 * The ids that the user uses and has not hidden, as the host reports them: the
 * default model and the explicit enabled list. Empty when the host has no
 * answer. `decorateCatalogRows` keeps these ids in the picker, and the Claude
 * providers keep a custom row that has one of them.
 */
export function getUsedModelIds(provider: string): string[] {
  return callHost<string[]>('getRetainedModelIds', [], () => deps.getRetainedModelIds(provider));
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
  const retained = getUsedModelIds(provider);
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
    lastKey: null,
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

/**
 * Why a reported list cannot be used, or null when it can. A list with no
 * models is not a success.
 */
function listProblem(models: unknown): ModelDetectionError | null {
  if (!Array.isArray(models) || !models.every(isModelRecord)) {
    const message = 'The tool returned models in a format the app cannot read';
    return new ModelDetectionError('check-failed', message);
  }
  if (models.length === 0) {
    return new ModelDetectionError('check-failed', 'The tool listed no models');
  }
  return null;
}

function isModelRecord(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return typeof (value as { rowId?: unknown }).rowId === 'string';
}

/** A copy of the record without the keys whose value is `undefined`. */
function withoutUndefined(record: DetectedModelRecord): DetectedModelRecord {
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined)
  ) as unknown as DetectedModelRecord;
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
