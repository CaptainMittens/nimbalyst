// @vitest-environment node
/**
 * Unit tests for the fixed panel database queries.
 *
 * A fake database records the SQL and the parameters. The tests prove three
 * things: the workspace is always `$1` and comes from the host, the SQL text
 * never changes with the arguments, and bad arguments stop before any SQL runs.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  PANEL_DATABASE_SQL,
  buildPanelDatabaseQuery,
  runPanelDatabaseQuery,
} from '../panelDatabaseQueries';
import type { ReadOnlyDb } from '../backendDatabaseQueries';

// The logger pulls in the app shell, so the unit test swaps it for a stub.
vi.mock('../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));

const WS = '/Users/me/project';
const SINCE = '2026-11-15T00:00:00Z';

/** One valid call for every query, with the SQL key it must use. */
const VALID_CALLS: Array<[string, unknown, keyof typeof PANEL_DATABASE_SQL]> = [
  ['sessions', { order: 'newest', since: SINCE }, 'sessionsNewest'],
  ['sessions', { order: 'id', afterId: 'a' }, 'sessionsById'],
  ['sessionById', { id: 's1' }, 'sessionById'],
  ['sessionCount', {}, 'sessionCount'],
  ['editedFiles', { newestSessions: { since: SINCE, limit: 10 } }, 'editedFilesNewest'],
  ['editedFiles', { afterSessionId: 's1', afterPath: 'a.ts' }, 'editedFilesPage'],
  ['sessionMessages', { sessionId: 's1', kinds: ['assistant', 'tool'] }, 'sessionMessages'],
  ['trackerItems', { order: 'updated' }, 'trackerItemsUpdated'],
  ['trackerItems', { order: 'id', afterId: 'x' }, 'trackerItemsById'],
  ['trackerItemById', { id: 't1' }, 'trackerItemById'],
  ['trackerItemCount', {}, 'trackerItemCount'],
  ['trackerBody', { itemId: 't1' }, 'trackerBody'],
  ['trackerTypeDefs', {}, 'trackerTypeDefs'],
];

/** A fake database that records every call and returns the given rows. */
function fakeDb(rows: unknown[] = []): ReadOnlyDb & { calls: Array<{ sql: string; params: unknown[] | undefined }> } {
  const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
  return {
    calls,
    queryReadOnly: async <T>(sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: rows as T[] };
    },
  };
}

describe('buildPanelDatabaseQuery', () => {
  it.each(VALID_CALLS)('%s %j binds the host workspace as $1 and uses its fixed SQL text', (name, args, key) => {
    const built = buildPanelDatabaseQuery(name, args, WS);
    expect(built.sql).toBe(PANEL_DATABASE_SQL[key]);
    expect(built.params[0]).toBe(WS);
    expect(built.sql).toContain('$1');
  });

  it('every SQL text filters on the workspace', () => {
    for (const sql of Object.values(PANEL_DATABASE_SQL)) {
      expect(sql).toMatch(/(workspace_id|workspace|project_path) = \$1/);
    }
  });

  it('refuses a workspace key in the arguments, so a panel cannot name a workspace', () => {
    expect(() => buildPanelDatabaseQuery('sessionById', { id: 's1', workspacePath: '/other' }, WS)).toThrow(/bad arguments/);
    expect(() => buildPanelDatabaseQuery('sessionCount', { workspace: '/other' }, WS)).toThrow(/bad arguments/);
  });

  it('keeps hostile argument text in the parameters and out of the SQL', () => {
    const evil = "x'; DROP TABLE ai_sessions; --";
    const built = buildPanelDatabaseQuery('sessionById', { id: evil }, WS);
    expect(built.sql).toBe(PANEL_DATABASE_SQL.sessionById);
    expect(built.sql).not.toContain('DROP');
    expect(built.params).toContain(evil);
  });

  it('refuses a blank workspace path before any SQL', () => {
    expect(() => buildPanelDatabaseQuery('sessionCount', {}, '')).toThrow(/no workspace path/);
    expect(() => buildPanelDatabaseQuery('sessionCount', {}, '   ')).toThrow(/no workspace path/);
  });

  it('refuses an unknown query name', () => {
    expect(() => buildPanelDatabaseQuery('dropEverything', {}, WS)).toThrow(/unknown query/);
    expect(() => buildPanelDatabaseQuery('__proto__', {}, WS)).toThrow(/unknown query/);
    expect(() => buildPanelDatabaseQuery(42, {}, WS)).toThrow(/unknown query/);
  });

  const BAD_CALLS: Array<[string, unknown, string]> = [
    ['sessions', { order: 'newest' }, 'newest order needs since'],
    ['sessions', { order: 'newest', since: 'not a date' }, 'bad since'],
    ['sessions', { order: 'sideways' }, 'bad order'],
    ['sessions', { order: 'newest', since: SINCE, limit: 1001 }, 'newest limit over 1000'],
    ['sessions', { order: 'id', limit: 5001 }, 'page limit over 5000'],
    ['sessions', { order: 'id', limit: 0 }, 'limit under 1'],
    ['sessions', { order: 'id', extra: 1 }, 'unknown key'],
    ['sessionById', {}, 'missing id'],
    ['sessionById', { id: '' }, 'empty id'],
    ['editedFiles', { newestSessions: { since: SINCE, limit: 10 }, afterPath: 'a' }, 'both forms'],
    ['editedFiles', { newestSessions: { since: SINCE } }, 'newestSessions without limit'],
    ['sessionMessages', { sessionId: 's1', kinds: [] }, 'empty kinds'],
    ['sessionMessages', { sessionId: 's1', kinds: ['user'] }, 'kind not allowed'],
    ['sessionMessages', { sessionId: 's1', kinds: ['tool'], limit: 5001 }, 'limit over 5000'],
    ['trackerItems', { order: 'updated', limit: 1001 }, 'limit over 1000'],
    ['trackerItems', {}, 'missing order'],
    ['trackerBody', {}, 'missing itemId'],
    ['trackerTypeDefs', { anything: 1 }, 'unknown key'],
  ];
  it.each(BAD_CALLS)('refuses bad arguments: %s %j (%s)', (name, args) => {
    expect(() => buildPanelDatabaseQuery(name, args, WS)).toThrow(/databaseQuery: bad arguments/);
  });

  it('turns includeArchived into a 0 or 1 flag, because SQLite cannot bind a boolean', () => {
    expect(buildPanelDatabaseQuery('sessionCount', {}, WS).params).toEqual([WS, 0]);
    expect(buildPanelDatabaseQuery('sessionCount', { includeArchived: true }, WS).params).toEqual([WS, 1]);
  });

  it('keeps the legacy newest-sessions page: since as ISO text and the limit', () => {
    const built = buildPanelDatabaseQuery('sessions', { order: 'newest', since: SINCE, includeArchived: true, limit: 1000 }, WS);
    expect(built.params).toEqual([WS, '2026-11-15T00:00:00.000Z', 1, 1000]);
    expect(built.limit).toBe(1000);
  });

  it('accepts an id page of 4000 rows, the largest page the project graph scheduler asks for', () => {
    expect(buildPanelDatabaseQuery('sessions', { order: 'id', limit: 4000 }, WS).limit).toBe(4000);
    expect(buildPanelDatabaseQuery('trackerItems', { order: 'id', limit: 4000 }, WS).limit).toBe(4000);
    expect(buildPanelDatabaseQuery('editedFiles', { limit: 4000 }, WS).limit).toBe(4000);
  });

  it('starts the id cursors at the empty string', () => {
    expect(buildPanelDatabaseQuery('sessions', { order: 'id' }, WS).params.slice(0, 2)).toEqual([WS, '']);
    expect(buildPanelDatabaseQuery('trackerItems', { order: 'id' }, WS).params.slice(0, 2)).toEqual([WS, '']);
    expect(buildPanelDatabaseQuery('editedFiles', {}, WS).params.slice(0, 3)).toEqual([WS, '', '']);
  });
});

describe('runPanelDatabaseQuery', () => {
  it('returns the raw rows from the database', async () => {
    const db = fakeDb([{ id: 's1' }, { id: 's2' }]);
    const rows = await runPanelDatabaseQuery(db, 'sessions', { order: 'id' }, WS);
    expect(rows).toEqual([{ id: 's1' }, { id: 's2' }]);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].params![0]).toBe(WS);
  });

  it('runs no SQL when the arguments are bad', async () => {
    const db = fakeDb();
    await expect(runPanelDatabaseQuery(db, 'sessions', { order: 'nope' }, WS)).rejects.toThrow(/bad arguments/);
    expect(db.calls).toHaveLength(0);
  });

  it('hides the database error text from the caller', async () => {
    const db: ReadOnlyDb = {
      queryReadOnly: async () => {
        throw new Error('relation "ai_sessions" column secret_col does not exist');
      },
    };
    const err = await runPanelDatabaseQuery(db, 'sessionCount', {}, WS).catch((e: Error) => e);
    expect((err as Error).message).toBe('databaseQuery: sessionCount failed');
    expect((err as Error).message).not.toContain('secret_col');
  });
});
