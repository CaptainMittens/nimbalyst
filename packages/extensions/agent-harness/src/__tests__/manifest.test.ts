/**
 * Tests for the manifest and the exports of the agent harness extension.
 *
 * The manifest holds the values that the host reads. The first test checks the values
 * of the spec. The second test checks that the manifest lists each AI tool that the
 * extension exports, under the name the host gives it. The third test checks that the
 * extension exports the editor, the dry run panel and the tools.
 */
import { describe, expect, it } from 'vitest';
import manifest from '../../manifest.json';
import * as ext from '../index';

describe('manifest', () => {
  it('has the spec values', () => {
    expect(manifest.contributions.customEditors[0].filePatterns[0]).toBe('*.harness');
    expect(manifest.contributions.customEditors[0].supportsSourceMode).toBe(true);
    expect(manifest.contributions.panels[0].id).toBe('dry-run');
    expect(manifest.contributions.panels[0].placement).toBe('fullscreen');
    expect(manifest.contributions.aiTools.length).toBe(4);
    expect(manifest.permissions.catalog[0]).toBe('nimbalyst-database-read');
    expect(manifest.defaultEnabled).toBe(false);
  });

  it('lists each exported AI tool as agent-harness.<name>', () => {
    for (const tool of ext.aiTools) {
      expect(manifest.contributions.aiTools).toContain(`agent-harness.${tool.name}`);
    }
  });
});

describe('extension exports', () => {
  it('exports the editor, the dry run panel and the tools', () => {
    expect(typeof ext.components.HarnessEditor).toBe('function');
    expect(ext.panels['dry-run']).toBeDefined();
    expect(typeof ext.panels['dry-run'].component).toBe('function');
    expect(ext.aiTools.length).toBe(4);
  });
});
