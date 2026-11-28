// @vitest-environment node
import { describe, expect, it } from 'vitest';
import * as ext from '../schema';
import * as sdk from '@nimbalyst/extension-sdk/harness';

describe('the extension uses the checker in extension-sdk', () => {
  it('re-exports the read half from the SDK (same function)', () => {
    expect(ext.parseHarness).toBe(sdk.parseHarness);
    expect(ext.RuleSchema).toBe(sdk.RuleSchema);
  });

  it('has no local evaluate.ts', () => {
    expect(Object.keys(import.meta.glob('../evaluate.ts'))).toEqual([]);
  });
});
