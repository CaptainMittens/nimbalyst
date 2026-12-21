// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_CODE_VARIANTS } from '../../../types';
import { setClaudeModelPickerSource } from '../../../../claudeCustomModels';
import { CLAUDE_CODE_VARIANT_VERSIONS } from '../../../../modelConstants';
import { getClaudeCodeModelShortLabel } from '../../../../modelLabels';
import {
  configureDetectedModelCatalog,
  decorateCatalogRows,
  recordReportedList,
  registerDetectionSource,
  resetDetectedModelCatalogForTests,
} from '../../../modelCatalog/detectedModelCatalog';
import type { DetectedModelRecord } from '../../../modelCatalog/types';
import { ClaudeCodeCliProvider } from '../../ClaudeCodeCliProvider';
import { ClaudeCodeProvider } from '../../ClaudeCodeProvider';
import { buildClaudeDetectedRows, getDetectedClaudeName, getDetectedClaudePin } from '../claudeDetectedRows';

const rec = (rowId: string, displayName: string, extra: Partial<DetectedModelRecord> = {}): DetectedModelRecord => ({
  rowId,
  model: rowId.slice(rowId.indexOf(':') + 1),
  displayName,
  ...extra,
});

/** Make a list the one in use, as a finished check does. */
function useDetectedList(provider: 'claude-code' | 'claude-code-cli', records: DetectedModelRecord[]): void {
  recordReportedList(provider, records, { cacheKey: 'key', persist: false });
}

// The catalog keeps its state in the module, so each test starts from an empty one.
afterEach(() => resetDetectedModelCatalogForTests());

describe('buildClaudeDetectedRows', () => {
  it('builds one row per record with the tool name', () => {
    const rows = buildClaudeDetectedRows('claude-code', [
      rec('claude-code:opus', 'Opus 5.5'),
      rec('claude-code:claude-mythos-5-2', 'Mythos 5.2'),
    ]);
    expect(rows.map((row) => [row.id, row.name])).toEqual([
      ['claude-code:opus', 'Claude Agent · Opus 5.5'],
      ['claude-code:opus-1m', 'Claude Agent · Opus 5.5 (1M)'],
      ['claude-code:claude-mythos-5-2', 'Claude Agent · Mythos 5.2'],
    ]);
    expect(rows.every((row) => row.provider === 'claude-code' && row.maxTokens === 8192)).toBe(true);
  });

  it('names Claude Code CLI rows with the CLI prefix', () => {
    const rows = buildClaudeDetectedRows('claude-code-cli', [rec('claude-code-cli:fable', 'Fable 5.2')]);
    expect(rows.map((row) => [row.id, row.name, row.provider])).toEqual([
      ['claude-code-cli:fable', 'Claude Code CLI · Fable 5.2', 'claude-code-cli'],
      ['claude-code-cli:fable-1m', 'Claude Code CLI · Fable 5.2 (1M)', 'claude-code-cli'],
    ]);
  });

  it('adds a -1m row only for opus and fable, and only while their base row is in the list', () => {
    const withoutThem = buildClaudeDetectedRows('claude-code', [
      rec('claude-code:sonnet', 'Sonnet 5.5'),
      rec('claude-code:haiku', 'Haiku 5.5'),
      rec('claude-code:claude-mythos-5-2', 'Mythos 5.2'),
    ]);
    expect(withoutThem.map((row) => row.id)).toEqual([
      'claude-code:sonnet',
      'claude-code:haiku',
      'claude-code:claude-mythos-5-2',
    ]);

    const fableOnly = buildClaudeDetectedRows('claude-code', [rec('claude-code:fable', 'Fable 5.2')]);
    expect(fableOnly.map((row) => row.id)).toEqual(['claude-code:fable', 'claude-code:fable-1m']);
  });

  it('puts the tool effort levels, in ascending order, on both rows of a model', () => {
    const rows = buildClaudeDetectedRows('claude-code', [
      rec('claude-code:opus', 'Opus 5.5', { effortLevels: ['max', 'low', 'not-a-level', 'high'] }),
    ]);
    expect(rows.map((row) => [row.id, row.effortLevels])).toEqual([
      ['claude-code:opus', ['low', 'high', 'max']],
      ['claude-code:opus-1m', ['low', 'high', 'max']],
    ]);
  });

  it('leaves effortLevels out when the tool reports none that the app knows', () => {
    const rows = buildClaudeDetectedRows('claude-code', [
      rec('claude-code:claude-mythos-5-2', 'Mythos 5.2'),
      rec('claude-code:haiku-4-5', 'Haiku 4.5', { effortLevels: [] }),
      rec('claude-code:sonnet', 'Sonnet 5.5', { effortLevels: ['not-a-level'] }),
    ]);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).not.toHaveProperty('effortLevels');
  });

  it('seeds the context window from the variant tables, and at 200k for an id they do not list', () => {
    const rows = buildClaudeDetectedRows('claude-code', [
      rec('claude-code:opus', 'Opus 5.5'),
      rec('claude-code:opus-4-8', 'Opus 4.8', { model: 'claude-opus-4-8' }),
      rec('claude-code:haiku-4-5', 'Haiku 4.5', { model: 'claude-haiku-4-5-20251001' }),
      rec('claude-code:claude-mythos-5-2', 'Mythos 5.2'),
    ]);
    expect(Object.fromEntries(rows.map((row) => [row.id, row.contextWindow]))).toEqual({
      'claude-code:opus': 1_000_000,
      'claude-code:opus-1m': 1_000_000,
      'claude-code:opus-4-8': 1_000_000,
      'claude-code:haiku-4-5': 200_000,
      'claude-code:claude-mythos-5-2': 200_000,
    });
  });

  it('keeps one row per id, and the first one wins', () => {
    const rows = buildClaudeDetectedRows('claude-code', [
      rec('claude-code:opus', 'Opus 5.5'),
      rec('claude-code:opus-1m', 'Opus Again (1M)'),
      rec('claude-code:opus', 'Opus Twice'),
      rec('claude-code:claude-mythos-5-2', 'Mythos 5.2'),
      rec('claude-code:claude-mythos-5-2', 'Mythos Twice'),
    ]);
    expect(rows.map((row) => [row.id, row.name])).toEqual([
      ['claude-code:opus', 'Claude Agent · Opus 5.5'],
      ['claude-code:opus-1m', 'Claude Agent · Opus 5.5 (1M)'],
      ['claude-code:claude-mythos-5-2', 'Claude Agent · Mythos 5.2'],
    ]);
  });

  it('keeps a fixed row that names the model of an alias as its own row', () => {
    const rows = buildClaudeDetectedRows('claude-code', [
      rec('claude-code:opus', 'Opus 5.5', { resolvedModel: 'claude-opus-5-5' }),
      rec('claude-code:claude-opus-5-5', 'Opus 5.5 (fixed)'),
    ]);
    expect(rows.map((row) => row.id)).toEqual(['claude-code:opus', 'claude-code:opus-1m', 'claude-code:claude-opus-5-5']);
  });

  it('builds nothing from an empty list', () => {
    expect(buildClaudeDetectedRows('claude-code', [])).toEqual([]);
  });
});

describe('getDetectedClaudePin', () => {
  it('gives the resolved model of the detected alias row', () => {
    useDetectedList('claude-code', [rec('claude-code:opus', 'Opus 5.6', { resolvedModel: 'claude-opus-5-6' })]);
    expect(getDetectedClaudePin('claude-code', 'opus')).toBe('claude-opus-5-6');
  });

  it('gives nothing when there is no list, no such row, or no resolved model', () => {
    expect(getDetectedClaudePin('claude-code', 'opus')).toBeUndefined();
    useDetectedList('claude-code', [
      rec('claude-code:opus', 'Opus 5.6', { resolvedModel: 'claude-opus-5-6' }),
      rec('claude-code:sonnet', 'Sonnet 5.5'),
    ]);
    expect(getDetectedClaudePin('claude-code', 'sonnet')).toBeUndefined();
    expect(getDetectedClaudePin('claude-code', 'haiku')).toBeUndefined();
  });

  it('reads only the list of the provider that it is asked for', () => {
    useDetectedList('claude-code-cli', [rec('claude-code-cli:opus', 'Opus 5.7', { resolvedModel: 'claude-opus-5-7' })]);
    expect(getDetectedClaudePin('claude-code-cli', 'opus')).toBe('claude-opus-5-7');
    expect(getDetectedClaudePin('claude-code', 'opus')).toBeUndefined();
  });
});

describe('getDetectedClaudeName and the label lookup', () => {
  it('gives the tool name of a row, by its row id', () => {
    useDetectedList('claude-code', [
      rec('claude-code:opus', 'Opus 5.6'),
      rec('claude-code:claude-mythos-5-2', 'Mythos 5.2 Preview'),
    ]);
    expect(getDetectedClaudeName('claude-code:opus')).toBe('Opus 5.6');
    expect(getDetectedClaudeName('claude-code:claude-mythos-5-2')).toBe('Mythos 5.2 Preview');
  });

  it('gives nothing for an id that the list lacks, an id of another provider, or an id without a provider', () => {
    useDetectedList('claude-code', [rec('claude-code:opus', 'Opus 5.6')]);
    expect(getDetectedClaudeName('claude-code:sonnet')).toBeUndefined();
    expect(getDetectedClaudeName('claude-code-cli:opus')).toBeUndefined();
    expect(getDetectedClaudeName('opus')).toBeUndefined();
  });

  it('gives nothing while the provider has no list', () => {
    expect(getDetectedClaudeName('claude-code:opus')).toBeUndefined();
  });

  it('is the lookup that labels use, so a detected name wins over the variant tables', () => {
    useDetectedList('claude-code', [
      rec('claude-code:opus', 'Opus 5.6'),
      rec('claude-code:claude-mythos-5-2', 'Mythos 5.2 Preview'),
    ]);
    expect(getClaudeCodeModelShortLabel('claude-code:opus')).toBe('Opus 5.6');
    expect(getClaudeCodeModelShortLabel('claude-code:opus-1m')).toBe('Opus 5.6 (1M)');
    expect(getClaudeCodeModelShortLabel('claude-code:claude-mythos-5-2')).toBe('Mythos 5.2 Preview');
    // No list for the CLI provider: the tables and the id name the model, as before.
    expect(getClaudeCodeModelShortLabel('claude-code-cli:opus')).toBe(`Opus ${CLAUDE_CODE_VARIANT_VERSIONS.opus}`);
  });

  it('matches a pinned full id through the row id of its variant', () => {
    // Claude Code reports `claude-opus-4-8`; the picker id of that row is the variant `opus-4-8`.
    useDetectedList('claude-code', [rec('claude-code:opus-4-8', 'Opus 4.8 Detected', { model: 'claude-opus-4-8' })]);
    expect(getDetectedClaudeName('claude-code:opus-4-8')).toBe('Opus 4.8 Detected');
    expect(getClaudeCodeModelShortLabel('claude-code:claude-opus-4-8')).toBe('Opus 4.8 Detected');
    expect(getClaudeCodeModelShortLabel('claude-code:opus-4-8')).toBe('Opus 4.8 Detected');
  });
});

describe.each([
  { provider: 'claude-code' as const, getModels: () => ClaudeCodeProvider.getModels() },
  { provider: 'claude-code-cli' as const, getModels: () => ClaudeCodeCliProvider.getModels() },
])('getModels for $provider', ({ provider, getModels }) => {
  const ids = async () => (await getModels()).map((model) => model.id);

  it('shows the full built-in list when no list was detected', async () => {
    const shown = await ids();
    expect(shown).toEqual(expect.arrayContaining(CLAUDE_CODE_VARIANTS.map((variant) => `${provider}:${variant}`)));
    expect(shown).toEqual(expect.arrayContaining([`${provider}:opus-1m`, `${provider}:fable-1m`]));
  });

  it('builds the rows from the detected list, and leaves out a built-in variant that the tool does not list', async () => {
    useDetectedList(provider, [
      rec(`${provider}:opus`, 'Opus 5.6', { resolvedModel: 'claude-opus-5-6' }),
      rec(`${provider}:claude-mythos-5-2`, 'Mythos 5.2'),
    ]);
    const models = await getModels();
    expect(models.map((model) => model.id)).toEqual([
      `${provider}:opus`,
      `${provider}:opus-1m`,
      `${provider}:claude-mythos-5-2`,
    ]);
    expect(models[0].name).toContain('Opus 5.6');
  });

  it('reads only the list of its own provider', async () => {
    const other = provider === 'claude-code' ? 'claude-code-cli' : 'claude-code';
    useDetectedList(other, [rec(`${other}:claude-mythos-5-2`, 'Mythos 5.2')]);
    expect(await ids()).toContain(`${provider}:sonnet-4-6`);
  });

  it('starts a check in the background and does not wait for it', async () => {
    resetDetectedModelCatalogForTests();
    configureDetectedModelCatalog({
      persistence: { loadAll: () => ({ lists: [], firstSeen: [] }), saveList: () => undefined, saveFirstSeen: () => undefined },
      getRetainedModelIds: () => [],
      isAutoCheckEnabled: () => true,
      onNewModels: () => undefined,
      onListChanged: () => undefined,
      onStatusChanged: () => undefined,
    });
    let finishCheck: (records: DetectedModelRecord[]) => void = () => undefined;
    const detect = vi.fn(() => new Promise<DetectedModelRecord[]>((resolve) => { finishCheck = resolve; }));
    registerDetectionSource(provider, () => ({ provider, getCacheKey: () => 'key', detect }));
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

    // The read comes back at once with the built-in list, while the check still runs.
    expect(await ids()).toContain(`${provider}:sonnet-4-6`);
    await settle();
    expect(detect).toHaveBeenCalledTimes(1);

    finishCheck([rec(`${provider}:claude-mythos-5-2`, 'Mythos 5.2')]);
    await settle();
    expect(await ids()).toEqual([`${provider}:claude-mythos-5-2`]);
  });

  // The Mythos stop-gap: a `modelPicker` row for a model that Claude Code lists later.
  describe('with a custom row for a model that the tool lists', () => {
    const customId = `${provider}:custom/claude-mythos-5-2`;
    const detectedId = `${provider}:claude-mythos-5-2`;

    /** The user uses `usedIds`; the tool lists the model; Claude settings hold the custom row. */
    function setUp(usedIds: string[]): void {
      configureDetectedModelCatalog({
        persistence: { loadAll: () => ({ lists: [], firstSeen: [] }), saveList: () => undefined, saveFirstSeen: () => undefined },
        getRetainedModelIds: () => usedIds,
        isAutoCheckEnabled: () => false,
        onNewModels: () => undefined,
        onListChanged: () => undefined,
        onStatusChanged: () => undefined,
      });
      useDetectedList(provider, [rec(detectedId, 'Mythos 5.2')]);
      setClaudeModelPickerSource(async () => ({
        options: [{ model: 'claude-mythos-5-2', label: 'My Mythos' }],
        replaceBuiltInOptions: false,
      }));
    }
    afterEach(() => setClaudeModelPickerSource(null));

    /** The rows as the picker handler builds them: the provider rows, then the catalog pass. */
    const pickerRows = async () => decorateCatalogRows(provider, await getModels());

    it('keeps the custom row of the default model as a normal row, and adds no unavailable row', async () => {
      setUp([customId]);
      const rows = await pickerRows();
      expect(rows.map((row) => row.id)).toEqual([customId, detectedId]);
      expect(rows.filter((row) => row.unavailable)).toEqual([]);
    });

    it('shows one row when the user does not use the custom row', async () => {
      setUp([]);
      expect((await pickerRows()).map((row) => row.id)).toEqual([detectedId]);
    });
  });
});
