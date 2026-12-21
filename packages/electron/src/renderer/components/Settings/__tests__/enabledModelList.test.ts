// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { withoutEnabledModel, withoutModelRow } from '../enabledModelList';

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

// Remove drops the row from the page's own lists at once. Asking main for the
// lists again would clear every provider's cache and read each one again.
describe('withoutModelRow', () => {
  const row = (id: string) => ({ id, name: id });

  it('drops the row of that id from that provider only, and keeps every other row and list', () => {
    const lists = {
      'claude-code': [row('claude-code:opus'), row('claude-code:retired'), row('claude-code:sonnet')],
      // Another provider's list is not touched, even when a row there has the same id.
      'claude-code-cli': [row('claude-code:retired'), row('claude-code-cli:opus')],
    };

    const next = withoutModelRow(lists, 'claude-code', 'claude-code:retired');

    expect(next['claude-code'].map((model) => model.id)).toEqual(['claude-code:opus', 'claude-code:sonnet']);
    expect(next['claude-code-cli']).toBe(lists['claude-code-cli']);
    expect(lists['claude-code']).toHaveLength(3);
  });

  it('returns the same object when the row is not there, so the caller can skip the update', () => {
    const lists = { 'openai-codex': [row('openai-codex:gpt-5')] };

    expect(withoutModelRow(lists, 'openai-codex', 'openai-codex:gone')).toBe(lists);
    expect(withoutModelRow(lists, 'antigravity-gemini-agent', 'openai-codex:gpt-5')).toBe(lists);
  });
});
