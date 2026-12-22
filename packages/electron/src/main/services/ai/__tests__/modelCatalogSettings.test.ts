// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { ProviderConfig } from '../../../../shared/settings/keys';
import { isModelEnabled } from '../modelEnablementFilter';
import { createModelCatalogSettingsHooks, getRetainedModelIds, joinNewModels } from '../modelCatalogSettings';

describe('getRetainedModelIds', () => {
  it('retains the default model and the explicit list', () => {
    expect(
      getRetainedModelIds('claude-code', {
        defaultModel: 'claude-code:opus-5',
        providerSettings: { 'claude-code': { enabled: true, models: ['claude-code:sonnet-4-6', 'claude-code:opus-5'] } },
      })
    ).toEqual(['claude-code:opus-5', 'claude-code:sonnet-4-6']);
  });

  // The picker does not show a model that a non-empty list leaves out, even while
  // the tool offers it. When the tool drops it, it must not come back as a row.
  it('leaves out a default model that a non-empty enabled list leaves out', () => {
    expect(
      getRetainedModelIds('claude-code', {
        defaultModel: 'claude-code:opus-5',
        providerSettings: { 'claude-code': { enabled: true, models: ['claude-code:sonnet-4-6'] } },
      })
    ).toEqual(['claude-code:sonnet-4-6']);
    expect(
      getRetainedModelIds('openai', {
        defaultModel: 'openai:gpt-6',
        providerSettings: { openai: { enabled: true, models: ['openai:gpt-5'] } },
      })
    ).toEqual(['openai:gpt-5']);
  });

  // The picker's own rules decide, so a Claude list can let a default model through
  // without naming it: the provider id means "all models", and a listed base
  // variant also enables its 1M row.
  it('retains a default model that the Claude rules let through a non-empty list', () => {
    const retained = (models: string[], defaultModel: string) =>
      getRetainedModelIds('claude-code', {
        defaultModel,
        providerSettings: { 'claude-code': { enabled: true, models } },
      });

    expect(retained(['claude-code', 'claude-code:sonnet'], 'claude-code:opus')).toEqual([
      'claude-code:opus',
      'claude-code:sonnet',
    ]);
    expect(retained(['claude-code:opus'], 'claude-code:opus-1m')).toEqual(['claude-code:opus-1m', 'claude-code:opus']);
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

describe('createModelCatalogSettingsHooks', () => {
  function hooksFor(configs: Record<string, ProviderConfig | undefined>, defaultModel?: string) {
    const saved: Array<{ provider: string; config: ProviderConfig }> = [];
    const hooks = createModelCatalogSettingsHooks({
      getDefaultModel: () => defaultModel,
      getProviderConfig: (provider) => configs[provider],
      saveProviderConfig: (provider, config) => {
        saved.push({ provider, config });
      },
    });
    return { hooks, saved };
  }

  // An empty list means "all enabled". Writing the new id into it would turn
  // that into an explicit list of one model and hide every other model.
  it.each(['claude-code', 'claude-code-cli', 'openai'])(
    'leaves an empty or missing list of %s as it is when a check finds new models',
    (provider) => {
      for (const config of [{ enabled: true, models: [] }, { enabled: true }, undefined]) {
        const { hooks, saved } = hooksFor({ [provider]: config });
        hooks.onNewModels(provider, [`${provider}:opus-5`]);
        expect(saved).toEqual([]);
      }
    }
  );

  it.each(['claude-code', 'claude-code-cli', 'openai'])(
    'adds a new id to the explicit list of %s and saves the other settings as they were',
    (provider) => {
      const config = {
        enabled: true,
        models: [`${provider}:opus-4`],
        hiddenModels: [`${provider}:haiku`],
        modelEffortDefaults: { [`${provider}:opus-4`]: 'high' },
      };
      const { hooks, saved } = hooksFor({ [provider]: config });

      hooks.onNewModels(provider, [`${provider}:opus-5`]);

      expect(saved).toEqual([{ provider, config: { ...config, models: [`${provider}:opus-4`, `${provider}:opus-5`] } }]);
      // The settings that were read stay as they were.
      expect(config.models).toEqual([`${provider}:opus-4`]);
    }
  );

  it('saves nothing when every new id is already in the list', () => {
    const { hooks, saved } = hooksFor({ 'claude-code': { enabled: true, models: ['claude-code:opus-5'] } });

    hooks.onNewModels('claude-code', ['claude-code:opus-5']);

    expect(saved).toEqual([]);
  });

  // The picker reads the settings through `normalizeCodexProviderConfig`, which
  // drops the saved list of a provider that finds its own models. A list that
  // the picker ignores must not bring back rows, or get new ids written into it.
  it.each(['openai-codex', 'copilot-cli', 'antigravity-gemini-agent'])(
    'ignores the saved list of %s, as the picker does',
    (provider) => {
      const { hooks, saved } = hooksFor(
        { [provider]: { enabled: true, models: [`${provider}:retired-flash`] } },
        `${provider}:gpt-6`
      );

      expect(hooks.getRetainedModelIds(provider)).toEqual([`${provider}:gpt-6`]);
      hooks.onNewModels(provider, [`${provider}:gpt-7`]);
      expect(saved).toEqual([]);
    }
  );

  it('reads the retained ids from the default model and from the settings of the asked provider only', () => {
    const { hooks } = hooksFor(
      {
        'claude-code': {
          enabled: true,
          models: ['claude-code:sonnet-4-6', 'claude-code:opus-5'],
          hiddenModels: ['claude-code:haiku'],
        },
        openai: { enabled: true, models: ['openai:gpt-5'] },
      },
      'claude-code:opus-5'
    );

    expect(hooks.getRetainedModelIds('claude-code')).toEqual(['claude-code:opus-5', 'claude-code:sonnet-4-6']);
    expect(hooks.getRetainedModelIds('openai')).toEqual(['openai:gpt-5']);
    expect(hooks.getRetainedModelIds('opencode')).toEqual([]);
  });
});
