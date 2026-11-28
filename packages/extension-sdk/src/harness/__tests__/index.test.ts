// @vitest-environment node
/**
 * Tests for the browser-safe entry of the harness checker (`../index.ts`).
 *
 * The first two cases check that the entry hands out every public name. The third case
 * reads the source of the entry and of the three files behind it, and checks that none of
 * them loads a Node-only module, so a browser bundle can use the entry.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as harness from '../index.js';

describe('harness browser entry', () => {
  it('exports the checker functions', () => {
    expect(harness.parseHarness).toBeTypeOf('function');
    expect(harness.evaluateToolCall).toBeTypeOf('function');
    expect(harness.splitCommandParts).toBeTypeOf('function');
    expect(harness.initShellParser).toBeTypeOf('function');
    expect(harness.findUnreadableShell).toBeTypeOf('function');
  });

  it('exports the schema objects', () => {
    expect(harness.HarnessSchema).toBeTypeOf('object');
    expect(harness.RuleSchema).toBeTypeOf('object');
    expect(harness.BeforeToolCondition).toBeTypeOf('object');
  });

  it('keeps Node-only code out of the entry and the files behind it', () => {
    const folder = join(dirname(fileURLToPath(import.meta.url)), '..');
    for (const name of ['index.ts', 'schema.ts', 'unreadable.ts', 'evaluate.ts']) {
      const source = readFileSync(join(folder, name), 'utf8');
      // A Node module is loaded with a quoted `node:` name. Plain words such as `node: Node` are fine.
      expect(source, `${name} loads a node: module`).not.toMatch(/['"]node:/);
      expect(source, `${name} uses createRequire`).not.toContain('createRequire');
    }
  });
});
