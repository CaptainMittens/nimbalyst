// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { afterEach, beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { z } from 'zod';
import type { FirstSeenRecord, SavedModelList, SavedModelScan } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import {
  createModelCatalogPersistence,
  firstSeenRecordSchema,
  openModelCatalogStore,
  savedModelListSchema,
  savedModelScanSchema,
  type KeyValueStore,
} from '../modelCatalogStore';

// A plain object stands in for electron-store.
const memory = (data: Record<string, unknown>): KeyValueStore => ({
  get: (key) => data[key],
  set: (key, value) => {
    data[key] = value;
  },
});

function savedList(provider: string, overrides: Partial<SavedModelList> = {}): SavedModelList {
  return {
    version: 1,
    provider,
    cacheKey: 'claude 2.1.0 subscription',
    refreshedAt: 1_766_000_000_000,
    models: [
      {
        rowId: `${provider}:opus`,
        model: 'opus',
        displayName: 'Opus',
        description: 'The most capable model',
        resolvedModel: 'claude-opus-4-7',
        effortLevels: ['low', 'high'],
      },
      { rowId: `${provider}:haiku`, model: 'haiku', displayName: 'Haiku', contextWindow: 32768 },
    ],
    ...overrides,
  };
}

function firstSeenRecord(provider: string): FirstSeenRecord {
  return {
    version: 1,
    provider,
    firstSeen: { [`${provider}:opus`]: 0, [`${provider}:haiku`]: 1_766_000_100_000 },
    picked: [`${provider}:haiku`],
    names: { [`${provider}:opus`]: 'Opus', [`${provider}:haiku`]: 'Haiku' },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// A schema drops every key that it does not name. A field that someone adds to
// the catalog types, and not here, would save without an error and be gone after
// the next start. These lines fail the typecheck when a schema and its type differ.
describe('the store schemas', () => {
  it('describe the same shapes as the catalog types', () => {
    expectTypeOf<z.infer<typeof savedModelListSchema>>().toEqualTypeOf<SavedModelList>();
    expectTypeOf<z.infer<typeof firstSeenRecordSchema>>().toEqualTypeOf<FirstSeenRecord>();
    expectTypeOf<z.infer<typeof savedModelScanSchema>>().toEqualTypeOf<SavedModelScan>();
  });
});

describe('createModelCatalogPersistence', () => {
  it('round-trips a valid list and firstSeen record', () => {
    const persistence = createModelCatalogPersistence(memory({}));
    persistence.saveList(savedList('claude-code'));
    persistence.saveFirstSeen(firstSeenRecord('claude-code'));

    expect(persistence.loadAll()).toEqual({
      lists: [savedList('claude-code')],
      firstSeen: [firstSeenRecord('claude-code')],
    });
  });

  it('keeps one record per provider and replaces the record of the provider that it saves again', () => {
    const persistence = createModelCatalogPersistence(memory({}));
    persistence.saveList(savedList('openai'));
    persistence.saveList(savedList('claude-code', { cacheKey: 'first' }));
    persistence.saveList(savedList('claude-code', { cacheKey: 'second' }));
    persistence.saveFirstSeen(firstSeenRecord('openai'));
    persistence.saveFirstSeen(firstSeenRecord('claude-code'));

    const { lists, firstSeen } = persistence.loadAll();
    expect(lists).toHaveLength(2);
    expect(lists).toContainEqual(savedList('openai'));
    expect(lists).toContainEqual(savedList('claude-code', { cacheKey: 'second' }));
    expect(firstSeen).toHaveLength(2);
  });

  it('skips a record that fails the check, with one warning, and keeps the good ones', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const persistence = createModelCatalogPersistence(
      memory({
        lists: { 'claude-code': { version: 1, models: 'oops' } },
        firstSeen: {},
      })
    );
    expect(persistence.loadAll().lists).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockClear();
    const mixed = createModelCatalogPersistence(
      memory({
        lists: { 'claude-code': { version: 1, models: 'oops' }, openai: savedList('openai') },
        firstSeen: { openai: { ...firstSeenRecord('openai'), picked: 'oops' }, copilot: firstSeenRecord('copilot') },
      })
    );
    expect(mixed.loadAll()).toEqual({ lists: [savedList('openai')], firstSeen: [firstSeenRecord('copilot')] });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('drops a record with another version', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const persistence = createModelCatalogPersistence(
      memory({
        lists: { 'claude-code': { ...savedList('claude-code'), version: 2 } },
        firstSeen: { 'claude-code': { ...firstSeenRecord('claude-code'), version: 2 } },
      })
    );
    expect(persistence.loadAll()).toEqual({ lists: [], firstSeen: [] });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  // The catalog never saves an empty list. A hand-edited file with one must count as no saved
  // list, so the provider shows its built-in rows instead of an empty picker.
  it('skips a saved list that holds no models, with one warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const persistence = createModelCatalogPersistence(
      memory({
        lists: { 'claude-code': savedList('claude-code', { models: [] }), openai: savedList('openai') },
        firstSeen: {},
      })
    );
    expect(persistence.loadAll().lists).toEqual([savedList('openai')]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('treats a missing file as empty', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(createModelCatalogPersistence(memory({})).loadAll()).toEqual({ lists: [], firstSeen: [] });
    expect(warn).not.toHaveBeenCalled();
  });

  it('treats a map that is not a map as empty, and a later save replaces it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const persistence = createModelCatalogPersistence(memory({ lists: ['oops'], firstSeen: 'oops' }));
    expect(persistence.loadAll()).toEqual({ lists: [], firstSeen: [] });
    expect(warn).toHaveBeenCalledTimes(2);

    persistence.saveList(savedList('openai'));
    expect(persistence.loadAll().lists).toEqual([savedList('openai')]);
  });

  it('gives an empty result, with one warning, when the store throws on a read', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken: KeyValueStore = {
      get: () => {
        throw new Error('The disk is gone');
      },
      set: () => undefined,
    };
    expect(createModelCatalogPersistence(broken).loadAll()).toEqual({ lists: [], firstSeen: [] });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// These tests use the real store, because a plain object cannot show how it
// reads a dot in a key or what it does with a file that will not parse.
describe('the model-catalog store on disk', () => {
  const profile = app.getPath('userData');
  const file = path.join(profile, 'model-catalog.json');

  beforeAll(() => {
    // The tests below damage the file on purpose. Stop at once if the profile is not a temporary one.
    expect(profile.startsWith(os.tmpdir())).toBe(true);
  });

  beforeEach(() => {
    fs.rmSync(file, { force: true });
  });

  it('keeps a provider id with dots as one entry after a restart', () => {
    const provider = 'ext.acme.models';
    const first = createModelCatalogPersistence(openModelCatalogStore());
    first.saveList(savedList(provider));
    first.saveFirstSeen(firstSeenRecord(provider));
    first.saveList(savedList('claude-code'));

    // A new store reads the file again, as the next start does.
    const { lists, firstSeen } = createModelCatalogPersistence(openModelCatalogStore()).loadAll();
    expect(lists).toHaveLength(2);
    expect(lists).toContainEqual(savedList(provider));
    expect(lists).toContainEqual(savedList('claude-code'));
    expect(firstSeen).toEqual([firstSeenRecord(provider)]);
  });

  it('keeps one Settings scan per project after a restart, and skips a bad one', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const scan = (scope: string, cacheKey: string | null): SavedModelScan => ({
      version: 1, provider: 'claude-code', scope, cacheKey,
      models: [{ id: 'claude-code:custom/claude-x.1', name: 'X', effortLevels: ['low'] }],
      windows: { 'claude-x.1': 1_000_000 },
    });
    const first = createModelCatalogPersistence(openModelCatalogStore());
    first.saveScan?.(scan('["claude-code","/my.project"]', 'old'));
    first.saveScan?.(scan('["claude-code","/my.project"]', 'new'));
    first.saveScan?.(scan('["claude-code",null]', null));
    first.saveScan?.({ ...scan('bad', null), windows: { x: 'oops' } } as unknown as SavedModelScan);

    expect(createModelCatalogPersistence(openModelCatalogStore()).loadScans?.()).toEqual([
      scan('["claude-code","/my.project"]', 'new'),
      scan('["claude-code",null]', null),
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('starts empty from a file that will not parse, and saves again', () => {
    // The store logs about the file that it sets aside. That is not what this test checks.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fs.writeFileSync(file, '{ "lists": { "openai": { "version": 1,');

    const persistence = createModelCatalogPersistence(openModelCatalogStore());
    expect(persistence.loadAll()).toEqual({ lists: [], firstSeen: [] });

    persistence.saveList(savedList('openai'));
    expect(createModelCatalogPersistence(openModelCatalogStore()).loadAll().lists).toEqual([savedList('openai')]);
  });

  it('does not stop the app when the store cannot open', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The store refuses a settings file that is a link.
    fs.symlinkSync(path.join(profile, 'elsewhere.json'), file);

    const store = openModelCatalogStore();
    expect(warn).toHaveBeenCalledTimes(1);

    const persistence = createModelCatalogPersistence(store);
    expect(persistence.loadAll()).toEqual({ lists: [], firstSeen: [] });
    expect(() => persistence.saveList(savedList('openai'))).not.toThrow();
    expect(fs.existsSync(path.join(profile, 'elsewhere.json'))).toBe(false);
  });
});
