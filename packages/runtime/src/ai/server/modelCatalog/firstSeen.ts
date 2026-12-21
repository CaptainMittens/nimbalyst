import type { DetectedModelRecord, FirstSeenRecord } from './types';

/** A model keeps its New tag for 7 days after it first appeared. */
export const NEW_TAG_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Fold a fresh list into the first-seen record. Every function here returns a
 * new record and leaves the one it received as it was.
 *
 * With no record yet (`null`), or a record that holds no ids, no baseline exists
 * yet. This list becomes the silent baseline: every id gets 0 and nothing counts
 * as new. Later, an id that the record has never held gets `now` and shows up in
 * `addedIds`. Ids that a later list no longer carries stay in the record, so a
 * model that returns is not new a second time and keeps its name.
 */
export function updateFirstSeen(
  record: FirstSeenRecord | null,
  provider: string,
  models: DetectedModelRecord[],
  now: number
): { record: FirstSeenRecord; addedIds: string[] } {
  const firstSeen = { ...record?.firstSeen };
  const names = { ...record?.names };
  const addedIds: string[] = [];
  const isBaseline = !record || Object.keys(record.firstSeen).length === 0;

  for (const { rowId, displayName } of models) {
    if (!Object.hasOwn(firstSeen, rowId)) {
      firstSeen[rowId] = isBaseline ? 0 : now;
      if (!isBaseline) addedIds.push(rowId);
    }
    names[rowId] = displayName;
  }

  return {
    record: { version: 1, provider, firstSeen, picked: record?.picked ?? [], names },
    addedIds,
  };
}

/** Ids that are New at `now`: first seen less than 7 days ago, not the baseline, not picked. */
export function newModelIds(record: FirstSeenRecord | null, now: number): string[] {
  if (!record) return [];
  return Object.entries(record.firstSeen)
    .filter(
      ([rowId, seenAt]) =>
        seenAt > 0 && now - seenAt < NEW_TAG_MS && !record.picked.includes(rowId)
    )
    .map(([rowId]) => rowId);
}

/**
 * Record that the user picked this model, which clears its New tag. A repeat
 * pick returns the same record.
 */
export function markPicked(record: FirstSeenRecord, rowId: string): FirstSeenRecord {
  return record.picked.includes(rowId) ? record : { ...record, picked: [...record.picked, rowId] };
}
