// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { assertHarnessSupported, HarnessUnsupportedError } from '../harnessProviderSupport';
import type { HarnessLayer, HarnessStack } from '../harnessStack';

/** A plain layer. No file read is needed, because the check only counts layers. */
const layer: HarnessLayer = { source: 'workspace', path: '/w/a.harness', sha256: 'a', text: '' };

/** A stack with exactly one layer. */
const ONE: HarnessStack = { layers: [layer] };

describe('assertHarnessSupported', () => {
  it.each(['openai-codex-acp', 'claude-code-cli', 'copilot-cli', 'openai-realtime'])(
    '%s throws with one layer',
    (provider) => {
      expect(() => assertHarnessSupported(provider, ONE)).toThrow(HarnessUnsupportedError);
    },
  );

  it('claude-code passes with one layer', () => {
    expect(() => assertHarnessSupported('claude-code', ONE)).not.toThrow();
  });

  it('openai-codex passes', () => {
    expect(() => assertHarnessSupported('openai-codex', ONE)).not.toThrow();
  });

  it('opencode passes', () => {
    expect(() => assertHarnessSupported('opencode', ONE)).not.toThrow();
  });

  it('system passes with one layer', () => {
    expect(() => assertHarnessSupported('system', ONE)).not.toThrow();
  });

  it('copilot-cli passes with an empty stack', () => {
    expect(() => assertHarnessSupported('copilot-cli', { layers: [] })).not.toThrow();
  });
});
