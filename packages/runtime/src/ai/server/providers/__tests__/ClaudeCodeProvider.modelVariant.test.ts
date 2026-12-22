// @vitest-environment node
import { afterEach, describe, it, expect } from 'vitest';
import { claudeSdkPinForVariant, resolveClaudeCodeModelVariant } from '../../types';
import { recordReportedList, resetDetectedModelCatalogForTests } from '../../modelCatalog/detectedModelCatalog';
import type { DetectedModelRecord } from '../../modelCatalog/types';
// Loading this module registers the lookup that the resolver reads for a detected pin.
import '../claudeCode/claudeDetectedRows';

const DEFAULT_MODEL = 'claude-code:opus-1m';

describe('resolveClaudeCodeModelVariant', () => {
  it.each(['claude-code', 'claude-code-cli'])('resolves explicit 5.6 and preserves the 5.5 and 5 generations for %s', (provider) => {
    expect(resolveClaudeCodeModelVariant(`${provider}:opus-5-6`, DEFAULT_MODEL)).toBe('claude-opus-5-6');
    expect(resolveClaudeCodeModelVariant(`${provider}:sonnet-5-6`, DEFAULT_MODEL)).toBe('claude-sonnet-5-6');
    expect(resolveClaudeCodeModelVariant(`${provider}:opus-5-5`, DEFAULT_MODEL)).toBe('claude-opus-5-5');
    expect(resolveClaudeCodeModelVariant(`${provider}:opus-5-5-1m`, DEFAULT_MODEL)).toBe('claude-opus-5-5[1m]');
    expect(resolveClaudeCodeModelVariant(`${provider}:opus-5`, DEFAULT_MODEL)).toBe('claude-opus-5');
    expect(resolveClaudeCodeModelVariant(`${provider}:sonnet-5-5`, DEFAULT_MODEL)).toBe('claude-sonnet-5-5');
    expect(resolveClaudeCodeModelVariant(`${provider}:sonnet-5-5-1m`, DEFAULT_MODEL)).toBe('claude-sonnet-5-5[1m]');
    // Saved sonnet-5 defaults stay on Sonnet 5 after the canonical row moved on.
    expect(resolveClaudeCodeModelVariant(`${provider}:sonnet-5`, DEFAULT_MODEL)).toBe('claude-sonnet-5');
  });

  describe('standard variants (no extended context)', () => {
    it('resolves sonnet to the pinned Sonnet 5.6 model id', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:sonnet', DEFAULT_MODEL)).toBe('claude-sonnet-5-6');
    });

    it('resolves opus variant', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:opus', DEFAULT_MODEL)).toBe('claude-opus-5-6');
    });

    it('resolves haiku to Haiku 5.5 and keeps haiku-4-5 pinned', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:haiku', DEFAULT_MODEL)).toBe('claude-haiku-5-5');
      expect(resolveClaudeCodeModelVariant('claude-code:haiku-5-5', DEFAULT_MODEL)).toBe('claude-haiku-5-5');
      expect(resolveClaudeCodeModelVariant('claude-code:haiku-4-5', DEFAULT_MODEL)).toBe('claude-haiku-4-5-20251001');
    });

    it('resolves fable to the pinned Fable 5.2 model id', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:fable', DEFAULT_MODEL)).toBe('claude-fable-5-2');
      expect(resolveClaudeCodeModelVariant('claude-code:fable-5-2', DEFAULT_MODEL)).toBe('claude-fable-5-2');
    });

    it('keeps sessions saved on fable-5-1 on Fable 5.1', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:fable-5-1', DEFAULT_MODEL)).toBe('claude-fable-5-1');
    });

    it('resolves pinned fable-5 to the previous-generation model id', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:fable-5', DEFAULT_MODEL)).toBe('claude-fable-5');
    });

    it('fable-1m resolves to the pinned id with the [1m] suffix', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:fable-1m', DEFAULT_MODEL)).toBe('claude-fable-5-2[1m]');
    });

    it('uses default model when config model is undefined', () => {
      expect(resolveClaudeCodeModelVariant(undefined, DEFAULT_MODEL)).toBe('claude-opus-5-6[1m]');
    });

    it('uses default model when config model is empty string', () => {
      expect(resolveClaudeCodeModelVariant('', DEFAULT_MODEL)).toBe('claude-opus-5-6[1m]');
    });
  });

  describe('extended context (1M) variants', () => {
    it('sonnet-1m resolves to the pinned Sonnet 5.6 id with [1m]', () => {
      // CLI 2.1.284 accepts claude-sonnet-5-5[1m] (native 1M either way).
      const result = resolveClaudeCodeModelVariant('claude-code:sonnet-1m', DEFAULT_MODEL);
      expect(result).toBe('claude-sonnet-5-6[1m]');
    });

    it('sonnet-5-1m preserves the previous generation with [1m]', () => {
      const result = resolveClaudeCodeModelVariant('claude-code:sonnet-5-1m', DEFAULT_MODEL);
      expect(result).toBe('claude-sonnet-5[1m]');
    });

    it('opus-1m resolves to pinned 5.6 with [1m]', () => {
      const result = resolveClaudeCodeModelVariant('claude-code:opus-1m', DEFAULT_MODEL);
      expect(result).toBe('claude-opus-5-6[1m]');
    });

    it('haiku-1m resolves to claude-haiku-5-5[1m]', () => {
      const result = resolveClaudeCodeModelVariant('claude-code:haiku-1m', DEFAULT_MODEL);
      expect(result).toBe('claude-haiku-5-5[1m]');
    });

    it('opus-5-1m preserves the previous generation with [1m]', () => {
      const result = resolveClaudeCodeModelVariant('claude-code:opus-5-1m', DEFAULT_MODEL);
      expect(result).toBe('claude-opus-5[1m]');
    });

    it('opus-4-8-1m pinned variant resolves to claude-opus-4-8[1m]', () => {
      const result = resolveClaudeCodeModelVariant('claude-code:opus-4-8-1m', DEFAULT_MODEL);
      expect(result).toBe('claude-opus-4-8[1m]');
    });
  });

  describe('SDK compatibility', () => {
    it('standard variants are valid SDK model values', () => {
      const validSdkValues = ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5'];
      for (const variant of ['sonnet', 'opus', 'haiku']) {
        const result = resolveClaudeCodeModelVariant(`claude-code:${variant}`, DEFAULT_MODEL);
        expect(validSdkValues).toContain(result);
      }
    });

    it('1M variants include [1m] suffix that SDK uses for beta auto-detection', () => {
      // The SDK checks model.includes("[1m]") to auto-add the context-1m-2025-08-07 beta.
      // This is critical because --betas is ignored for OAuth users.
      const variants = ['sonnet-1m', 'opus-1m', 'haiku-1m'];
      for (const variant of variants) {
        const result = resolveClaudeCodeModelVariant(`claude-code:${variant}`, DEFAULT_MODEL);
        expect(result).toContain('[1m]');
      }
    });

    it('standard variants do NOT include [1m] suffix', () => {
      const variants = ['sonnet', 'opus', 'haiku'];
      for (const variant of variants) {
        const result = resolveClaudeCodeModelVariant(`claude-code:${variant}`, DEFAULT_MODEL);
        expect(result).not.toContain('[1m]');
      }
    });
  });

  describe('pinned-version variants', () => {
    it('opus-4-8 resolves to the full claude-opus-4-8 SDK model ID', () => {
      // Pinned after the canonical `opus` alias was bumped to Opus 5, so users
      // can keep selecting 4.8 explicitly.
      const result = resolveClaudeCodeModelVariant('claude-code:opus-4-8', DEFAULT_MODEL);
      expect(result).toBe('claude-opus-4-8');
    });

    it('opus-4-7 resolves to the full claude-opus-4-7 SDK model ID', () => {
      // Pinned after the canonical `opus` alias was bumped forward, so users
      // can keep selecting 4.7 explicitly.
      const result = resolveClaudeCodeModelVariant('claude-code:opus-4-7', DEFAULT_MODEL);
      expect(result).toBe('claude-opus-4-7');
    });

    it('opus-4-7-1m resolves to claude-opus-4-7[1m]', () => {
      const result = resolveClaudeCodeModelVariant('claude-code:opus-4-7-1m', DEFAULT_MODEL);
      expect(result).toBe('claude-opus-4-7[1m]');
    });

    it('opus-4-6 resolves to the full claude-opus-4-6 SDK model ID', () => {
      // Pinned variants always point at a specific Anthropic model, not
      // whatever "latest opus" happens to be, so users can stay on 4.6
      // after the canonical `opus` alias is bumped.
      const result = resolveClaudeCodeModelVariant('claude-code:opus-4-6', DEFAULT_MODEL);
      expect(result).toBe('claude-opus-4-6');
    });

    it('opus-4-6-1m resolves to claude-opus-4-6[1m]', () => {
      // Opus 4.6 needs the context-1m-2025-08-07 beta header for 1M context;
      // the SDK adds it when it sees the [1m] suffix.
      const result = resolveClaudeCodeModelVariant('claude-code:opus-4-6-1m', DEFAULT_MODEL);
      expect(result).toBe('claude-opus-4-6[1m]');
    });
  });

  describe('full claude- ids', () => {
    it('sends a full claude- id to the SDK unchanged', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:claude-mythos-5-2', 'claude-code:opus')).toBe('claude-mythos-5-2');
      expect(resolveClaudeCodeModelVariant('claude-code-cli:claude-mythos-5-2', 'claude-code:opus')).toBe('claude-mythos-5-2');
    });

    it('adds [1m] to a full id saved with -1m, the same way it does for a variant', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:claude-mythos-5-2-1m', DEFAULT_MODEL)).toBe('claude-mythos-5-2[1m]');
    });

    // The opus alias pins to the same value today, so this test cannot tell the id from the
    // alias. "never moves a fixed version or a saved full id to the alias pin" below can.
    it('sends the full id claude-opus-5-5 unchanged', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:claude-opus-5-5', DEFAULT_MODEL)).toBe('claude-opus-5-5');
    });

    it('gives a pinned full id the same SDK value as its variant', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:claude-opus-4-8', DEFAULT_MODEL)).toBe('claude-opus-4-8');
      expect(resolveClaudeCodeModelVariant('claude-code:claude-opus-4-8-1m', DEFAULT_MODEL)).toBe('claude-opus-4-8[1m]');
      expect(resolveClaudeCodeModelVariant('claude-code:claude-haiku-4-5-20251001', DEFAULT_MODEL)).toBe('claude-haiku-4-5-20251001');
    });

    it('still throws for an id without the claude- prefix', () => {
      expect(() => resolveClaudeCodeModelVariant('claude-code:gpt-6', DEFAULT_MODEL)).toThrow('Unsupported Claude Agent model');
    });
  });

  describe('fallback behavior', () => {
    it('throws for an unrecognized provider', () => {
      expect(() => resolveClaudeCodeModelVariant('openai:gpt-4', DEFAULT_MODEL)).toThrow(
        'Claude Agent requires a claude-code:* model identifier'
      );
    });

    it('throws for an unrecognized variant', () => {
      expect(() => resolveClaudeCodeModelVariant('claude-code:unknown', DEFAULT_MODEL)).toThrow(
        'Unsupported Claude Agent model'
      );
    });

    it('handles raw variant names without provider prefix', () => {
      expect(resolveClaudeCodeModelVariant('sonnet', DEFAULT_MODEL)).toBe('claude-sonnet-5-6');
    });

    it('handles raw variant names with -1m suffix', () => {
      expect(resolveClaudeCodeModelVariant('opus-1m', DEFAULT_MODEL)).toBe('claude-opus-5-6[1m]');
    });

    it('accepts raw pinned opus-5 without provider prefix', () => {
      expect(resolveClaudeCodeModelVariant('opus-5', DEFAULT_MODEL)).toBe('claude-opus-5');
    });

    it('accepts raw pinned opus-4-8 variant without provider prefix', () => {
      expect(resolveClaudeCodeModelVariant('opus-4-8', DEFAULT_MODEL)).toBe('claude-opus-4-8');
    });
  });

  describe('pins from the detected list', () => {
    const detectedOpus = (provider: string, resolvedModel?: string): DetectedModelRecord => ({
      rowId: `${provider}:opus`,
      model: 'opus',
      displayName: 'Opus',
      ...(resolvedModel ? { resolvedModel } : {}),
    });
    const useList = (provider: 'claude-code' | 'claude-code-cli', records: DetectedModelRecord[]) =>
      recordReportedList(provider, records, { cacheKey: 'key', persist: false });

    afterEach(() => resetDetectedModelCatalogForTests());

    it('pins an alias to the detected resolvedModel', () => {
      useList('claude-code', [detectedOpus('claude-code', 'claude-opus-5-6')]);
      expect(resolveClaudeCodeModelVariant('claude-code:opus', DEFAULT_MODEL)).toBe('claude-opus-5-6');
      expect(resolveClaudeCodeModelVariant('claude-code:opus-1m', DEFAULT_MODEL)).toBe('claude-opus-5-6[1m]');
      // A session with no model of its own runs on the default model, which is an alias here.
      expect(resolveClaudeCodeModelVariant(undefined, DEFAULT_MODEL)).toBe('claude-opus-5-6[1m]');
    });

    it('pins an input that does not parse as a combined id in the same way', () => {
      useList('claude-code', [detectedOpus('claude-code', 'claude-opus-5-6')]);
      expect(resolveClaudeCodeModelVariant('opus', DEFAULT_MODEL)).toBe('claude-opus-5-6');
      expect(resolveClaudeCodeModelVariant('opus-1m', DEFAULT_MODEL)).toBe('claude-opus-5-6[1m]');
    });

    it('keeps the table pin for a variant when the list gives it no resolvedModel', () => {
      useList('claude-code', [detectedOpus('claude-code')]);
      expect(resolveClaudeCodeModelVariant('claude-code:opus', DEFAULT_MODEL)).toBe('claude-opus-5-6');
      expect(resolveClaudeCodeModelVariant('claude-code:sonnet', DEFAULT_MODEL)).toBe('claude-sonnet-5-6');
    });

    it('never moves a fixed version or a saved full id to the alias pin', () => {
      useList('claude-code', [
        detectedOpus('claude-code', 'claude-opus-5-6'),
        { rowId: 'claude-code:opus-4-8', model: 'claude-opus-4-8', displayName: 'Opus 4.8' },
      ]);
      expect(resolveClaudeCodeModelVariant('claude-code:opus-4-8', DEFAULT_MODEL)).toBe('claude-opus-4-8');
      // The id of a release stays on that release when the alias moves to the next one.
      expect(resolveClaudeCodeModelVariant('claude-code:claude-opus-5-5', DEFAULT_MODEL)).toBe('claude-opus-5-5');
      expect(resolveClaudeCodeModelVariant('claude-code:claude-mythos-5-2', DEFAULT_MODEL)).toBe('claude-mythos-5-2');
    });

    it('reads the list of the provider in the id', () => {
      useList('claude-code-cli', [detectedOpus('claude-code-cli', 'claude-opus-5-7')]);
      expect(resolveClaudeCodeModelVariant('claude-code-cli:opus', DEFAULT_MODEL)).toBe('claude-opus-5-7');
      expect(resolveClaudeCodeModelVariant('claude-code:opus', DEFAULT_MODEL)).toBe('claude-opus-5-6');
    });

    // The SDK path and the CLI path both call this one function for the pin.
    it('claudeSdkPinForVariant gives the detected pin, then the table pin, then the variant itself', () => {
      useList('claude-code', [detectedOpus('claude-code', 'claude-opus-5-6')]);
      expect(claudeSdkPinForVariant('claude-code', 'opus')).toBe('claude-opus-5-6');
      expect(claudeSdkPinForVariant('claude-code', 'sonnet')).toBe('claude-sonnet-5-6');
      expect(claudeSdkPinForVariant('claude-code', 'a-future-alias')).toBe('a-future-alias');
      expect(claudeSdkPinForVariant('claude-code-cli', 'opus')).toBe('claude-opus-5-6');
    });
  });
});
