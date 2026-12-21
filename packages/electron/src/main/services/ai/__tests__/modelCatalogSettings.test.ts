// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isModelEnabled } from '../modelEnablementFilter';
import { getRetainedModelIds, joinNewModels } from '../modelCatalogSettings';

describe('getRetainedModelIds', () => {
  it('retains the default model and the explicit list', () => {
    expect(
      getRetainedModelIds('claude-code', {
        defaultModel: 'claude-code:opus-5',
        providerSettings: { 'claude-code': { enabled: true, models: ['claude-code:sonnet-4-6'] } },
      })
    ).toEqual(['claude-code:opus-5', 'claude-code:sonnet-4-6']);
  });

  it('retains only the default model when the list is empty or missing', () => {
    const settings = (models?: string[]) => ({
      defaultModel: 'openai:gpt-6',
      providerSettings: { openai: { enabled: true, models } },
    });
    expect(getRetainedModelIds('openai', settings([]))).toEqual(['openai:gpt-6']);
    expect(getRetainedModelIds('openai', settings(undefined))).toEqual(['openai:gpt-6']);
    expect(getRetainedModelIds('openai', { defaultModel: 'openai:gpt-6', providerSettings: {} })).toEqual([
      'openai:gpt-6',
    ]);
  });

  it('ignores a default model of another provider, also one with a longer provider id', () => {
    const providerSettings = { 'claude-code': { enabled: true, models: ['claude-code:sonnet'] } };
    expect(getRetainedModelIds('claude-code', { defaultModel: 'claude-code-cli:opus', providerSettings })).toEqual([
      'claude-code:sonnet',
    ]);
    expect(getRetainedModelIds('claude-code', { defaultModel: 'openai:gpt-6', providerSettings })).toEqual([
      'claude-code:sonnet',
    ]);
    expect(getRetainedModelIds('claude-code', { defaultModel: undefined, providerSettings })).toEqual([
      'claude-code:sonnet',
    ]);
  });

  it('returns each id once, the default model first, then the list in its own order', () => {
    expect(
      getRetainedModelIds('openai', {
        defaultModel: 'openai:gpt-6',
        providerSettings: {
          openai: { enabled: true, models: ['openai:gpt-5', 'openai:gpt-6', 'openai:gpt-7', 'openai:gpt-5'] },
        },
      })
    ).toEqual(['openai:gpt-6', 'openai:gpt-5', 'openai:gpt-7']);
  });

  it('leaves out a hidden default model', () => {
    expect(
      getRetainedModelIds('openai', {
        defaultModel: 'openai:gpt-6',
        providerSettings: {
          openai: { enabled: true, models: ['openai:gpt-5'], hiddenModels: ['openai:gpt-6'] },
        },
      })
    ).toEqual(['openai:gpt-5']);
  });

  it('leaves out a hidden id from the explicit list', () => {
    expect(
      getRetainedModelIds('openai', {
        defaultModel: undefined,
        providerSettings: {
          openai: { enabled: true, models: ['openai:gpt-5', 'openai:gpt-6'], hiddenModels: ['openai:gpt-5'] },
        },
      })
    ).toEqual(['openai:gpt-6']);
  });

  it('leaves out list entries that are not a model of this provider', () => {
    // A Claude list can hold the provider id itself, which means "all models".
    // That is no model, so the picker must not show it as a row.
    expect(
      getRetainedModelIds('claude-code', {
        defaultModel: undefined,
        providerSettings: {
          'claude-code': { enabled: true, models: ['claude-code', 'openai:gpt-6', 'claude-code:sonnet'] },
        },
      })
    ).toEqual(['claude-code:sonnet']);
  });
});

describe('joinNewModels', () => {
  it('joins new ids to a non-empty explicit list only', () => {
    const config = { enabled: true, models: ['openai:gpt-6'] };
    expect(joinNewModels('openai', ['openai:gpt-7'], config)).toEqual(['openai:gpt-6', 'openai:gpt-7']);
    // The caller writes the result to the settings, so the list that came in stays as it was.
    expect(config.models).toEqual(['openai:gpt-6']);

    expect(joinNewModels('openai', ['openai:gpt-7'], { enabled: true, models: [] })).toBeNull();
  });

  it('returns null for a provider with no explicit list', () => {
    expect(joinNewModels('openai', ['openai:gpt-7'], undefined)).toBeNull();
    expect(joinNewModels('openai', ['openai:gpt-7'], { enabled: true })).toBeNull();
  });

  it('returns null when the list already holds every id', () => {
    const config = { enabled: true, models: ['openai:gpt-6', 'openai:gpt-7'] };
    expect(joinNewModels('openai', ['openai:gpt-7'], config)).toBeNull();
    expect(joinNewModels('openai', [], config)).toBeNull();
  });

  it('adds only the missing ids, each once, in the order given', () => {
    expect(
      joinNewModels(
        'openai',
        ['openai:gpt-8', 'openai:gpt-6', 'openai:gpt-7', 'openai:gpt-8'],
        { enabled: true, models: ['openai:gpt-6'] }
      )
    ).toEqual(['openai:gpt-6', 'openai:gpt-8', 'openai:gpt-7']);
  });

  it('never adds an id of another provider to the list', () => {
    expect(
      joinNewModels('openai', ['claude-code:opus-5', 'openai:gpt-7'], { enabled: true, models: ['openai:gpt-6'] })
    ).toEqual(['openai:gpt-6', 'openai:gpt-7']);
    expect(joinNewModels('openai', ['claude-code:opus-5'], { enabled: true, models: ['openai:gpt-6'] })).toBeNull();
  });

  it('keeps a hidden id hidden after it joins the list', () => {
    const config = { enabled: true, models: ['openai:gpt-6'], hiddenModels: ['openai:gpt-7'] };
    const joined = joinNewModels('openai', ['openai:gpt-7', 'openai:gpt-8'], config);
    expect(joined).toEqual(['openai:gpt-6', 'openai:gpt-7', 'openai:gpt-8']);

    const after = { ...config, models: joined! };
    expect(isModelEnabled({ id: 'openai:gpt-7', provider: 'openai' }, after)).toBe(false);
    // The id that was not hidden joins and shows.
    expect(isModelEnabled({ id: 'openai:gpt-8', provider: 'openai' }, after)).toBe(true);
  });
});
