// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  getClaudeCodeModelLabel,
  getClaudeCodeModelShortLabel,
  getModelDisplayName,
  getModelShortName,
  labelFromClaudeModelId,
  parseModelInfo,
  setClaudeLabelLookup,
} from '../modelLabels';
import { CLAUDE_MODELS } from '../modelConstants';
import { registerClaudeCustomModelOptions } from '../claudeCustomModels';

afterEach(() => setClaudeLabelLookup(undefined));

describe('Claude labels for a full id that the variant tables do not list', () => {
  it.each([
    ['claude-code:claude-mythos-5-2', 'Mythos 5.2'],
    ['claude-code:claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-code-cli:claude-sonnet-4-6', 'Sonnet 4.6'],
  ])('labels %s as %s', (id, label) => {
    expect(getClaudeCodeModelShortLabel(id)).toBe(label);
    expect(getClaudeCodeModelLabel(id)).toContain(label);
  });

  it('names a full id after itself, not after Sonnet, and keeps the provider prefix', () => {
    expect(getClaudeCodeModelLabel('claude-code:claude-opus-5-5')).toBe('Claude Agent · Opus 5.5');
    expect(getClaudeCodeModelLabel('claude-code-cli:claude-mythos-5-2')).toBe('Claude Code CLI · Mythos 5.2');
  });

  it('keeps the 1M mark on a full id', () => {
    expect(getClaudeCodeModelShortLabel('claude-code:claude-mythos-5-2-1m')).toBe('Mythos 5.2 (1M)');
    expect(getClaudeCodeModelLabel('claude-code:claude-mythos-5-2-1m')).toBe('Claude Agent · Mythos 5.2 (1M)');
  });

  it('names an id that does not parse by its own text', () => {
    expect(getClaudeCodeModelShortLabel('claude-code:unknown')).toBe('Unknown');
    expect(getClaudeCodeModelShortLabel('claude-opus-4-1')).toBe('Opus 4.1');
  });

  it('keeps the bare legacy claude-code id on Sonnet, because that id means Sonnet', () => {
    expect(getClaudeCodeModelShortLabel('claude-code')).toBe('Sonnet 5.6');
  });

  it('gives the phone label path the same name', () => {
    expect(parseModelInfo('claude-code:claude-mythos-5-2')).toMatchObject({
      providerId: 'claude-code',
      modelName: 'Mythos 5.2',
      shortModelName: 'Mythos 5.2',
    });
  });
});

describe('labelFromClaudeModelId', () => {
  it.each([
    ['claude-mythos-5-2', 'Mythos 5.2'],
    ['claude-opus-5-5', 'Opus 5.5'],
    ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-sonnet-5', 'Sonnet 5'],
    ['claude-mythos', 'Mythos'],
    ['claude-mythos-5-2-preview', 'Mythos 5.2 Preview'],
    ['Claude-Mythos-5-2', 'Mythos 5.2'],
    // The two examples in the iOS `genericLabel` doc comment, so both platforms agree.
    ['claude-code:opus-5-10', 'Opus 5.10'],
    ['claude-sonnet-4-5-20250929', 'Sonnet 4.5'],
    ['claude-mythos-5-2-1m', 'Mythos 5.2'],
  ])('%s gives %s', (id, label) => {
    expect(labelFromClaudeModelId(id)).toBe(label);
  });
});

describe('the detected-name lookup', () => {
  it('is asked first, and the 1M mark is added after the detected name', () => {
    setClaudeLabelLookup((id) => (id === 'claude-code:claude-mythos-5-2' ? 'Mythos 5.2 Preview' : undefined));
    expect(getClaudeCodeModelShortLabel('claude-code:claude-mythos-5-2')).toBe('Mythos 5.2 Preview');
    expect(getClaudeCodeModelShortLabel('claude-code:claude-mythos-5-2-1m')).toBe('Mythos 5.2 Preview (1M)');
    expect(getClaudeCodeModelLabel('claude-code:claude-mythos-5-2')).toBe('Claude Agent · Mythos 5.2 Preview');
  });

  it('wins over the variant tables', () => {
    setClaudeLabelLookup((id) => (id === 'claude-code:opus' ? 'Opus 5.6' : undefined));
    expect(getClaudeCodeModelShortLabel('claude-code:opus')).toBe('Opus 5.6');
    expect(getClaudeCodeModelShortLabel('claude-code:sonnet')).toBe('Sonnet 5.6');
  });

  it('never replaces the label of a custom gateway model from modelPicker', () => {
    registerClaudeCustomModelOptions([{ model: 'Fast', label: 'Fast Combo' }]);
    setClaudeLabelLookup(() => 'Detected');
    expect(getClaudeCodeModelShortLabel('claude-code:custom/Fast')).toBe('Fast Combo');
  });

  it('lets the id name the model when it has no answer, and when it is cleared', () => {
    setClaudeLabelLookup(() => undefined);
    expect(getClaudeCodeModelShortLabel('claude-code:claude-mythos-5-2')).toBe('Mythos 5.2');
    setClaudeLabelLookup(() => 'Detected');
    setClaudeLabelLookup(undefined);
    expect(getClaudeCodeModelShortLabel('claude-code:claude-mythos-5-2')).toBe('Mythos 5.2');
  });
});

describe('the Claude chat model names', () => {
  it('names an unlisted chat model with the same rule as every other Claude label', () => {
    expect(getModelDisplayName('claude', 'claude-mythos-5-2')).toBe('Mythos 5.2');
  });

  it('gives an unlisted chat model the same short name, and keeps the table short name of a listed one', () => {
    expect(getModelShortName('claude', 'claude-mythos-5-2')).toBe('Mythos 5.2');
    expect(getModelShortName('claude', CLAUDE_MODELS[0].id)).toBe(CLAUDE_MODELS[0].shortName);
  });
});
