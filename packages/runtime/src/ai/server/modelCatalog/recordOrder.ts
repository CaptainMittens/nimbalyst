import type { DetectedModelRecord } from './types';

// One fixed locale, so that the order is the same on every machine.
// `numeric` puts `model-9` before `model-10`.
const rowIdCollator = new Intl.Collator('en', { numeric: true });

function compareRowIds(a: string, b: string): number {
  // Two ids can tie in the collator (`a01` and `a1`). The plain comparison then
  // decides, so that no input order can change the result.
  return rowIdCollator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * The records in one fixed order: by row id, whatever order the tool listed them.
 *
 * The catalog compares two lists in order. A tool that lists the same models in
 * a different order at the next check would read as a change, and each change
 * makes the registry announce and Settings reload. A source that has no order of
 * its own to keep calls this before it returns its records. Returns a new array.
 */
export function inRowIdOrder(records: DetectedModelRecord[]): DetectedModelRecord[] {
  return [...records].sort((a, b) => compareRowIds(a.rowId, b.rowId));
}
