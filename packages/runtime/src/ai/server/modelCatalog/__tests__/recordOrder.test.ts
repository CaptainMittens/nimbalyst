// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { inRowIdOrder } from '../recordOrder';
import type { DetectedModelRecord } from '../types';

const record = (rowId: string): DetectedModelRecord => ({ rowId, model: rowId, displayName: rowId });
const ids = (records: DetectedModelRecord[]) => records.map((entry) => entry.rowId);

describe('inRowIdOrder', () => {
  it('puts the numbers inside an id in the order of their value', () => {
    expect(ids(inRowIdOrder(['m-10', 'm-9', 'm-1'].map(record)))).toEqual(['m-1', 'm-9', 'm-10']);
  });

  it('gives one order for every order in which the tool can list the models, ids that tie in the collator included', () => {
    // `a01` and `a1` are equal for the collator. Only the plain comparison puts them in one order.
    const listed = ['a1', 'a01', 'B', 'b', 'a-2'];
    const expected = ids(inRowIdOrder(listed.map(record)));

    expect(ids(inRowIdOrder([...listed].reverse().map(record)))).toEqual(expected);
    expect(ids(inRowIdOrder([...listed.slice(2), ...listed.slice(0, 2)].map(record)))).toEqual(expected);
  });

  it('returns a new list and leaves the list it got as it was', () => {
    const given = ['b', 'a'].map(record);

    const sorted = inRowIdOrder(given);

    expect(sorted).not.toBe(given);
    expect(ids(given)).toEqual(['b', 'a']);
  });
});
