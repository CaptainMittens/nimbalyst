// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  behavesAsVariantForModelId,
  resolveClaudeModelPicker,
  setClaudeModelPickerSource,
  variantForBehavesAs,
  withClaudeCustomModels,
} from '../claudeCustomModels';
import type { AIModel } from '../server/types';

const builtIns: AIModel[] = [{ id: 'claude-code:opus', name: 'Claude Agent · Opus 5.5', provider: 'claude-code' }];

describe('resolveClaudeModelPicker', () => {
  it('takes the highest-precedence modelPicker wholesale and drops unusable entries', () => {
    const user = { modelPicker: { options: [{ model: 'UserOnly' }], replaceBuiltInOptions: true } };
    const project = {
      modelPicker: {
        options: [{ model: 'Fast', label: 'Fast Combo', behavesAs: 'claude-opus-4-8' }, { model: '  ' }, { label: 'no model' }, { model: 'Fast' }],
      },
    };
    const picker = resolveClaudeModelPicker([user, project, { env: {} }]);
    expect(picker.options).toEqual([{ model: 'Fast', label: 'Fast Combo', description: undefined, behavesAs: 'claude-opus-4-8' }]);
    expect(picker.replaceBuiltInOptions).toBe(false);
  });

  it('never hides built-ins when there is nothing to replace them with', () => {
    expect(resolveClaudeModelPicker([{ modelPicker: { options: [], replaceBuiltInOptions: true } }]).replaceBuiltInOptions).toBe(false);
  });
});

describe('withClaudeCustomModels', () => {
  afterEach(() => setClaudeModelPickerSource(null));

  it('adds custom rows ahead of built-ins, or replaces them, using behavesAs for capabilities', async () => {
    setClaudeModelPickerSource(async () => ({
      options: [{ model: 'Fast', label: 'Fast Combo', behavesAs: 'claude-opus-4-8' }, { model: 'Plain' }],
      replaceBuiltInOptions: false,
    }));
    const models = await withClaudeCustomModels('claude-code-cli', builtIns, '/ws');
    expect(models.map((m) => m.id)).toEqual(['claude-code-cli:custom/Fast', 'claude-code-cli:custom/Plain', 'claude-code:opus']);
    expect(models[0]).toMatchObject({ name: 'Claude Code CLI · Fast Combo', contextWindow: 1_000_000, behavesAs: 'claude-opus-4-8' });
    expect(models[1].contextWindow).toBe(200_000);
    expect(behavesAsVariantForModelId('claude-code:custom/Fast')).toBe('opus-4-8');
    expect(behavesAsVariantForModelId('claude-code:custom/Plain')).toBeUndefined();

    setClaudeModelPickerSource(async () => ({ options: [{ model: 'Smart' }], replaceBuiltInOptions: true }));
    expect((await withClaudeCustomModels('claude-code', builtIns, '/ws')).map((m) => m.id)).toEqual(['claude-code:custom/Smart']);
  });

  it('maps behavesAs ids to built-in variants', () => {
    expect(variantForBehavesAs('claude-sonnet-5-5')).toBe('sonnet-5-5');
    expect(variantForBehavesAs('claude-haiku-5-5')).toBe('haiku');
    expect(variantForBehavesAs('claude-haiku-4-5-20251001')).toBe('haiku-4-5');
    expect(variantForBehavesAs('gpt-5')).toBeUndefined();
  });

  describe('with a detected list', () => {
    const detectedRows: AIModel[] = [
      { id: 'claude-code:claude-mythos-5-2', name: 'Claude Agent · Mythos 5.2', provider: 'claude-code' },
    ];
    const detectedModels = new Set(['claude-mythos-5-2']);
    const usePicker = (options: { model: string; label?: string; behavesAs?: string }[], replaceBuiltInOptions = false) =>
      setClaudeModelPickerSource(async () => ({ options, replaceBuiltInOptions }));
    const idsOf = (models: AIModel[]) => models.map((m) => m.id);

    it('drops a custom row that names a detected model, so the picker shows the detected row only', async () => {
      usePicker([{ model: 'claude-mythos-5-2', label: 'My Mythos' }]);
      const models = await withClaudeCustomModels('claude-code', detectedRows, '/ws', detectedModels);
      expect(idsOf(models)).toEqual(['claude-code:claude-mythos-5-2']);
      expect(models[0].name).toBe('Claude Agent · Mythos 5.2');
    });

    it('keeps a custom row that the user uses, next to the detected row of the same model', async () => {
      usePicker([{ model: 'claude-mythos-5-2', label: 'My Mythos' }]);
      const models = await withClaudeCustomModels('claude-code', detectedRows, '/ws', detectedModels, () => ['claude-code:custom/claude-mythos-5-2']);
      expect(idsOf(models)).toEqual(['claude-code:custom/claude-mythos-5-2', 'claude-code:claude-mythos-5-2']);
      expect(models[0].name).toBe('Claude Agent · My Mythos');
    });

    it('still drops a custom row that the user does not use, when another id is in use', async () => {
      usePicker([{ model: 'claude-mythos-5-2' }]);
      const models = await withClaudeCustomModels('claude-code', detectedRows, '/ws', detectedModels, () => ['claude-code:custom/Fast', 'claude-code:sonnet']);
      expect(idsOf(models)).toEqual(['claude-code:claude-mythos-5-2']);
    });

    it('asks which ids the user uses only when a custom row clashes with a detected model', async () => {
      const used = vi.fn(() => ['claude-code:custom/Fast']);
      usePicker([{ model: 'Fast' }]);
      await withClaudeCustomModels('claude-code', detectedRows, '/ws', detectedModels, used);
      expect(used).not.toHaveBeenCalled();
    });

    it('compares the model names without regard to case', async () => {
      usePicker([{ model: 'Claude-Mythos-5-2' }]);
      const models = await withClaudeCustomModels('claude-code', detectedRows, '/ws', detectedModels);
      expect(idsOf(models)).toEqual(['claude-code:claude-mythos-5-2']);
    });

    it('keeps a custom row whose model the tool does not list', async () => {
      usePicker([{ model: 'claude-mythos-5-2' }, { model: 'Fast' }]);
      const models = await withClaudeCustomModels('claude-code', detectedRows, '/ws', detectedModels);
      expect(idsOf(models)).toEqual(['claude-code:custom/Fast', 'claude-code:claude-mythos-5-2']);
    });

    it('drops nothing when there is no detected list', async () => {
      usePicker([{ model: 'claude-mythos-5-2' }]);
      const models = await withClaudeCustomModels('claude-code', detectedRows, '/ws');
      expect(idsOf(models)).toEqual(['claude-code:custom/claude-mythos-5-2', 'claude-code:claude-mythos-5-2']);
    });

    it('keeps the custom rows, and drops nothing, when the user replaces the built-in options', async () => {
      // The built-in rows go away here, so dropping the custom row as a duplicate would lose the model.
      usePicker([{ model: 'claude-mythos-5-2' }], true);
      const models = await withClaudeCustomModels('claude-code', detectedRows, '/ws', detectedModels);
      expect(idsOf(models)).toEqual(['claude-code:custom/claude-mythos-5-2']);
    });

    it('still registers a dropped option, so a saved session on the custom id keeps its capabilities', async () => {
      usePicker([{ model: 'claude-mythos-5-2', behavesAs: 'claude-opus-4-8' }]);
      await withClaudeCustomModels('claude-code', detectedRows, '/ws', detectedModels);
      expect(behavesAsVariantForModelId('claude-code:custom/claude-mythos-5-2')).toBe('opus-4-8');
    });
  });
});
