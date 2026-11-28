// @vitest-environment node
import { describe, it, expect } from 'vitest';

describe('harness SDK source aliases (electron)', () => {
  it('resolves both harness specifiers', async () => {
    const sdk = await import('@nimbalyst/extension-sdk/harness');
    const node = await import('@nimbalyst/extension-sdk/harness/node');
    expect(typeof sdk.parseHarness).toBe('function');
    expect(typeof node.initShellParserFromPackages).toBe('function');
  });
});
