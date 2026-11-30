// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  BACKEND_DATABASE_METADATA_CHARS,
  BACKEND_DATABASE_SQL,
  BACKEND_DATABASE_TITLE_CHARS,
  buildBackendDatabaseQuery,
  mapBackendDatabaseRow,
  runBackendDatabaseQuery,
} from '../backendDatabaseQueries';
import type { ReadOnlyDb } from '../backendDatabaseQueries';
import { logger } from '../../utils/logger';

// The logger pulls in the app shell, so the unit test swaps it for a stub.
vi.mock('../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));

const WS = '/Users/me/project';
const ARGS = { messages: { since: '2026-11-15T00:00:00Z' }, sessions: { updatedSince: '2026-11-15T00:00:00Z' }, toolUsage: { day: '2026-11-28' }, fileEdits: { since: '2026-11-15T00:00:00Z' } } as const;

/** A full raw `ai_sessions` row, all 15 selected columns, with the given overrides on top. */
function sessionRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 's1',
    provider: 'claude-code',
    model: 'sonnet',
    title: 'A session',
    session_type: 'session',
    agent_role: null,
    created_by_session_id: null,
    parent_session_id: null,
    worktree_id: null,
    status: 'idle',
    mode: 'agent',
    is_archived: 0,
    metadata: '{}',
    created_at: '2026-11-20T00:00:00.000Z',
    updated_at: '2026-11-21T00:00:00.000Z',
    ...overrides,
  };
}

describe('backend database catalog', () => {
  it('binds $1 to the workspace for every query and filters on it', () => {
    for (const name of Object.keys(ARGS) as Array<keyof typeof ARGS>) {
      const q = buildBackendDatabaseQuery(name, ARGS[name], WS);
      expect(q.params[0]).toBe(WS);
      expect(q.sql).toMatch(/(workspace_id|project_path) = \$1/);
    }
  });
  it('starts every text with SELECT', () => {
    for (const sql of Object.values(BACKEND_DATABASE_SQL)) expect(sql.trimStart().startsWith('SELECT ')).toBe(true);
  });
  it('refuses caller SQL, a workspace path and any other extra key', () => {
    expect(() => buildBackendDatabaseQuery('messages', { ...ARGS.messages, sql: 'DELETE FROM ai_sessions' }, WS)).toThrow(/^databaseQuery: /);
    expect(() => buildBackendDatabaseQuery('sessions', { ...ARGS.sessions, workspacePath: '/other' }, WS)).toThrow(/^databaseQuery: /);
  });
  it('refuses an unknown query name', () => {
    expect(() => buildBackendDatabaseQuery('tracker_items', {}, WS)).toThrow(/^databaseQuery: unknown query/);
  });
  it('defaults the limit to 500 and refuses 501', () => {
    expect(buildBackendDatabaseQuery('messages', ARGS.messages, WS).limit).toBe(500);
    expect(() => buildBackendDatabaseQuery('messages', { ...ARGS.messages, limit: 501 }, WS)).toThrow(/^databaseQuery: /);
  });
  it('runs through queryReadOnly with 5000 ms and reports the next page', async () => {
    const queryReadOnly = vi.fn(async () => ({ rows: [{ id: 7, session_id: 's', created_at: '2026-11-20T00:00:00.000Z', message_kind: 'tool', hidden: 0, content: 'x', content_length: 1 }] }));
    const r = await runBackendDatabaseQuery({ queryReadOnly } as unknown as ReadOnlyDb, 'messages', { ...ARGS.messages, limit: 1 }, WS);
    expect(queryReadOnly).toHaveBeenCalledWith(BACKEND_DATABASE_SQL.messages, [WS, '2026-11-15T00:00:00.000Z', ['tool'], 0, 1], 5000);
    expect(r).toMatchObject({ more: true, nextAfterId: 7 });
  });
  it('maps SQLite and PGLite value types to the same row', () => {
    const fromPg = mapBackendDatabaseRow('sessions', sessionRaw({ created_at: new Date('2026-11-20T00:00:00Z'), is_archived: false, metadata: { a: 1 } }));
    const fromSqlite = mapBackendDatabaseRow('sessions', sessionRaw({ created_at: '2026-11-20T00:00:00.000Z', is_archived: 0, metadata: '{"a":1}' }));
    expect(fromPg).toEqual(fromSqlite);
    expect(fromPg).toMatchObject({ createdAt: '2026-11-20T00:00:00.000Z', isArchived: false, metadata: { a: 1 } });
  });
  it('turns bad or missing metadata into an empty object', () => {
    expect(mapBackendDatabaseRow('sessions', sessionRaw({ metadata: 'not json' })).metadata).toEqual({});
    expect(mapBackendDatabaseRow('sessions', sessionRaw({ metadata: null })).metadata).toEqual({});
  });
});

describe('empty workspace fails closed', () => {
  it.each(['', '   ', '\t\n'])('refuses the workspace %j for every query', (blank) => {
    for (const name of Object.keys(ARGS) as Array<keyof typeof ARGS>) {
      expect(() => buildBackendDatabaseQuery(name, ARGS[name], blank)).toThrow(/^databaseQuery: /);
    }
  });
  it('never calls queryReadOnly with a blank workspace', async () => {
    const queryReadOnly = vi.fn(async () => ({ rows: [] }));
    await expect(runBackendDatabaseQuery({ queryReadOnly } as unknown as ReadOnlyDb, 'toolUsage', ARGS.toolUsage, '')).rejects.toThrow(/^databaseQuery: /);
    await expect(runBackendDatabaseQuery({ queryReadOnly } as unknown as ReadOnlyDb, 'toolUsage', ARGS.toolUsage, '   ')).rejects.toThrow(/^databaseQuery: /);
    expect(queryReadOnly).not.toHaveBeenCalled();
  });
});

describe('size caps', () => {
  it('accepts a sessions afterId of 64 characters and refuses 65', () => {
    expect(() => buildBackendDatabaseQuery('sessions', { ...ARGS.sessions, afterId: 'a'.repeat(64) }, WS)).not.toThrow();
    expect(() => buildBackendDatabaseQuery('sessions', { ...ARGS.sessions, afterId: 'a'.repeat(65) }, WS)).toThrow(/^databaseQuery: /);
  });
  it('keeps a title of exactly the cap and cuts one more character', () => {
    expect(BACKEND_DATABASE_TITLE_CHARS).toBe(500);
    expect(mapBackendDatabaseRow('sessions', sessionRaw({ title: 't'.repeat(500) })).title).toHaveLength(500);
    expect(mapBackendDatabaseRow('sessions', sessionRaw({ title: 't'.repeat(501) })).title).toBe('t'.repeat(500));
  });
  it('keeps metadata whose JSON text is exactly the cap and returns {} for one more character', () => {
    expect(BACKEND_DATABASE_METADATA_CHARS).toBe(4096);
    // `{"k":""}` is 8 characters, so 4088 filler characters give exactly 4096.
    const atLimit = { k: 'x'.repeat(4088) };
    const overLimit = { k: 'x'.repeat(4089) };
    expect(JSON.stringify(atLimit)).toHaveLength(4096);
    expect(mapBackendDatabaseRow('sessions', sessionRaw({ metadata: JSON.stringify(atLimit) })).metadata).toEqual(atLimit);
    expect(mapBackendDatabaseRow('sessions', sessionRaw({ metadata: JSON.stringify(overLimit) })).metadata).toEqual({});
    // PGLite hands over an object, not text. The same cap applies.
    expect(mapBackendDatabaseRow('sessions', sessionRaw({ metadata: overLimit })).metadata).toEqual({});
  });
});

describe('toolUsage cursor', () => {
  const day = '2026-11-28';
  it('sends no cursor as two nulls on the first page', () => {
    const q = buildBackendDatabaseQuery('toolUsage', { day }, WS);
    expect(q.params).toEqual([WS, day, null, null, 500]);
  });
  it('builds the cursor parameters and moves the limit to $5', () => {
    const q = buildBackendDatabaseQuery('toolUsage', { day, limit: 7, afterId: JSON.stringify(['Read', 'claude-code']) }, WS);
    expect(q.params).toEqual([WS, day, 'Read', 'claude-code', 7]);
    expect(q.sql).toMatch(/LIMIT \$5/);
    expect(q.sql).not.toMatch(/\$6/);
  });
  it('treats a cursor of two empty strings as a real cursor, not as no cursor', () => {
    const q = buildBackendDatabaseQuery('toolUsage', { day, afterId: JSON.stringify(['', '']) }, WS);
    expect(q.params).toEqual([WS, day, '', '', 500]);
  });
  it('accepts a cursor of 512 characters and refuses 513', () => {
    // The JSON text `["<tool>","p"]` is 8 characters longer than the tool name.
    const cursorOf = (n: number) => JSON.stringify(['t'.repeat(n - 8), 'p']);
    expect(cursorOf(512)).toHaveLength(512);
    expect(() => buildBackendDatabaseQuery('toolUsage', { day, afterId: cursorOf(512) }, WS)).not.toThrow();
    expect(() => buildBackendDatabaseQuery('toolUsage', { day, afterId: cursorOf(513) }, WS)).toThrow(/^databaseQuery: /);
  });
  it.each(['', 'not json', '["only one"]', '[1,2]', '["a","b","c"]', '{"a":"b"}', 'null', '"text"'])('refuses the bad cursor %j', (afterId) => {
    expect(() => buildBackendDatabaseQuery('toolUsage', { day, afterId }, WS)).toThrow(/^databaseQuery: bad arguments for toolUsage[\s\S]*valid cursor/);
  });
  it('returns the cursor of the last row when there is more, and null when there is not', async () => {
    const raw = (tool: string, provider: string) => ({ tool_name: tool, mcp_server: null, mcp_tool: null, provider, day, count: 1, error_count: 0 });
    const queryReadOnly = vi.fn(async () => ({ rows: [raw('Edit', 'claude-code'), raw('Read', 'codex')] }));
    const db = { queryReadOnly } as unknown as ReadOnlyDb;
    const full = await runBackendDatabaseQuery(db, 'toolUsage', { day, limit: 2 }, WS);
    expect(full.more).toBe(true);
    expect(full.nextAfterId).toBe(JSON.stringify(['Read', 'codex']));
    const short = await runBackendDatabaseQuery(db, 'toolUsage', { day, limit: 3 }, WS);
    expect(short).toMatchObject({ more: false, nextAfterId: null });
  });
});

describe('database failure message', () => {
  it('throws a fixed text and sends the detail to the logger', async () => {
    const queryReadOnly = vi.fn(async () => {
      throw new Error('no such table: ai_sessions_secret_detail');
    });
    const err = await runBackendDatabaseQuery({ queryReadOnly } as unknown as ReadOnlyDb, 'sessions', ARGS.sessions, WS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('databaseQuery: sessions failed');
    expect((err as Error).message).not.toMatch(/ai_sessions_secret_detail/);
    expect(vi.mocked(logger.main.error).mock.calls.flat().join(' ')).toMatch(/ai_sessions_secret_detail/);
  });
});
