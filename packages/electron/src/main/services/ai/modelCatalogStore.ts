import { z } from 'zod';
import type { ModelCatalogPersistence } from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import type { FirstSeenRecord, SavedModelList, SavedModelScan } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import PrivateSettingsStore from '../../utils/privateSettingsStore';

/**
 * The `model-catalog` file in the user data folder. It holds three maps. `lists`
 * and `firstSeen` use the provider id as the key. `lists` holds the last good model list of each
 * provider. `firstSeen` holds when each model first appeared. `scans` holds the last
 * "Detect & Add AI Models" result of each project. A check or a scan rebuilds them, so nothing here may stop the app. A bad record, a bad file and a store
 * that throws all count as "nothing saved".
 */

/** The part of the store that this module uses. A test passes a plain object. */
export interface KeyValueStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

const detectedModelRecordSchema = z.object({
  rowId: z.string(),
  model: z.string(),
  displayName: z.string(),
  description: z.string().optional(),
  resolvedModel: z.string().optional(),
  effortLevels: z.array(z.string()).optional(),
  supportsCodexFast: z.boolean().optional(),
  contextWindow: z.number().optional(),
});

/**
 * A record with another `version`, or with no models, fails the check, so it
 * counts as "no saved list". The catalog never saves an empty list.
 */
export const savedModelListSchema = z.object({
  version: z.literal(1),
  provider: z.string(),
  cacheKey: z.string(),
  refreshedAt: z.number(),
  models: z.array(detectedModelRecordSchema).min(1),
});

export const firstSeenRecordSchema = z.object({
  version: z.literal(1),
  provider: z.string(),
  firstSeen: z.record(z.string(), z.number()),
  picked: z.array(z.string()),
  names: z.record(z.string(), z.string()),
});

export const savedModelScanSchema = z.object({
  version: z.literal(1),
  provider: z.string(),
  scope: z.string(),
  cacheKey: z.string().nullable(),
  models: z.array(z.object({ id: z.string(), name: z.string(), effortLevels: z.array(z.string()).optional() })),
  windows: z.record(z.string(), z.number()),
});

type MapKey = 'lists' | 'firstSeen' | 'scans';

/**
 * Open the store. When it cannot open (a disk error, or a settings file that is a
 * link), the app goes on with a store that keeps nothing between runs.
 */
export function openModelCatalogStore(): KeyValueStore {
  try {
    return new PrivateSettingsStore({
      name: 'model-catalog',
      // The file holds copies that the next check rebuilds. So the store clears a
      // file that it cannot parse. Without this option, one bad file makes every
      // read throw and blocks every later save. The cost: a bad read can also drop
      // the saved lists and New-tag baselines of the other providers. The next
      // check rebuilds them.
      clearInvalidConfig: true,
      defaults: { lists: {}, firstSeen: {}, scans: {} },
    });
  } catch (error) {
    console.warn('[ModelCatalogStore] Cannot open the model-catalog store. Nothing is saved in this run:', error);
    return createMemoryStore();
  }
}

function createMemoryStore(): KeyValueStore {
  const data = new Map<string, unknown>();
  return {
    get: (key) => data.get(key),
    set: (key, value) => {
      data.set(key, value);
    },
  };
}

/**
 * `loadAll` never throws. It skips a record that fails its check, with one
 * warning for each, and it gives an empty result when the store throws.
 */
export function createModelCatalogPersistence(store: KeyValueStore): ModelCatalogPersistence {
  return {
    loadAll() {
      try {
        return {
          lists: readRecords(store, 'lists', savedModelListSchema),
          firstSeen: readRecords(store, 'firstSeen', firstSeenRecordSchema),
        };
      } catch (error) {
        console.warn('[ModelCatalogStore] Cannot read the saved model lists:', error);
        return { lists: [], firstSeen: [] };
      }
    },
    saveList: (record: SavedModelList) => saveRecord(store, 'lists', record.provider, record),
    saveFirstSeen: (record: FirstSeenRecord) => saveRecord(store, 'firstSeen', record.provider, record),
    loadScans() {
      try {
        return readRecords(store, 'scans', savedModelScanSchema);
      } catch (error) {
        console.warn('[ModelCatalogStore] Cannot read the saved scans:', error);
        return [];
      }
    },
    saveScan: (record: SavedModelScan) => saveRecord(store, 'scans', record.scope, record),
  };
}

const recordMapSchema = z.record(z.string(), z.unknown());

function readMap(store: KeyValueStore, key: MapKey): Record<string, unknown> {
  const parsed = recordMapSchema.safeParse(store.get(key) ?? {});
  if (parsed.success) return parsed.data;
  console.warn(`[ModelCatalogStore] "${key}" is not a map of records. It counts as empty.`);
  return {};
}

function readRecords<T>(store: KeyValueStore, key: MapKey, schema: z.ZodType<T>): T[] {
  const records: T[] = [];
  for (const [id, value] of Object.entries(readMap(store, key))) {
    const parsed = schema.safeParse(value);
    if (parsed.success) {
      records.push(parsed.data);
    } else {
      console.warn(
        `[ModelCatalogStore] Skipped the saved "${key}" record of "${id}":\n${z.prettifyError(parsed.error)}`
      );
    }
  }
  return records;
}

// Read the whole map, replace one entry and write the map back. A path such as
// `lists.<provider>` is wrong: the store reads each dot in a path as a new level,
// and the id of an extension provider can hold dots.
function saveRecord(store: KeyValueStore, key: MapKey, id: string, record: object): void {
  store.set(key, { ...readMap(store, key), [id]: record });
}
