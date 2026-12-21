// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { withoutEnabledModel } from '../enabledModelList';

describe('withoutEnabledModel', () => {
  it('takes the id out of the explicit list and keeps the other ids in their order', () => {
    expect(withoutEnabledModel(['claude-code:opus', 'claude-code:opus-5', 'claude-code:sonnet'], 'claude-code:opus-5')).toEqual([
      'claude-code:opus',
      'claude-code:sonnet',
    ]);
  });

  it('leaves an empty list when the last id goes, which keeps its meaning: every model is enabled', () => {
    expect(withoutEnabledModel(['claude-code:opus-5'], 'claude-code:opus-5')).toEqual([]);
  });

  it('never adds the id: an empty or missing list stays as it is, so no other model gets switched off', () => {
    const empty: string[] = [];

    expect(withoutEnabledModel(empty, 'claude-code:opus-5')).toBe(empty);
    expect(withoutEnabledModel(undefined, 'claude-code:opus-5')).toBeUndefined();
  });

  it('returns the same list when the id is not in it, so the caller can skip the write', () => {
    const list = ['claude-code:opus', 'claude-code:sonnet'];

    expect(withoutEnabledModel(list, 'claude-code:opus-5')).toBe(list);
  });
});
