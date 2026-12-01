// @vitest-environment node
/**
 * Scope proof for the panel database queries on a real PGLite database.
 *
 * The tables use trimmed copies of the PGLite table text in
 * `database/worker.js`: only the columns the queries and the fixture use.
 * The read-only wrapper is the one in `database/__tests__/queryReadOnly.test.ts`.
 * The fixture comes from `panelDatabaseScopeFixture.ts`.
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { runPanelDatabaseQuery } from '../panelDatabaseQueries';
import type { ReadOnlyDb } from '../backendDatabaseQueries';
import { seedPanelFixture } from './panelDatabaseScopeFixture';

interface Pg {
  exec(sql: string): Promise<unknown>;
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: Pg) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Run one statement in a READ ONLY transaction, as `queryReadOnly` in the PGLite database worker does.
 *
 * Args:
 *   db: the PGLite database.
 *   sql: the statement.
 *   params: the `$1`-style parameters.
 *   timeoutMs: the statement timeout in milliseconds.
 *
 * Returns:
 *   the rows.
 */
async function queryReadOnly<T = unknown>(
  db: Pg,
  sql: string,
  params?: unknown[],
  timeoutMs = 5000,
): Promise<{ rows: T[] }> {
  return await db.transaction(async (tx) => {
    await tx.exec('SET TRANSACTION READ ONLY');
    await tx.exec(`SET LOCAL statement_timeout = '${timeoutMs}'`);
    return await tx.query<T>(sql, params);
  });
}

const SINCE = '2026-01-01T00:00:00Z';

// Table text copied from database/worker.js, with the columns the test does not use removed.
const TABLES = `
  CREATE TABLE ai_sessions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL DEFAULT 'default',
    provider TEXT NOT NULL,
    model TEXT,
    title TEXT NOT NULL DEFAULT 'New conversation',
    session_type TEXT DEFAULT 'session',
    agent_role TEXT DEFAULT 'standard',
    created_by_session_id TEXT REFERENCES ai_sessions(id) ON DELETE SET NULL,
    metadata JSONB DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    last_activity TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    status TEXT DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'waiting_for_input', 'error')),
    mode TEXT DEFAULT 'agent' CHECK (mode IN ('planning', 'agent')),
    is_archived BOOLEAN DEFAULT FALSE,
    worktree_id TEXT,
    parent_session_id TEXT REFERENCES ai_sessions(id) ON DELETE SET NULL
  );
  CREATE TABLE session_files (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    file_path TEXT NOT NULL,
    link_type TEXT NOT NULL CHECK (link_type IN ('edited', 'referenced', 'read')),
    timestamp TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    metadata JSONB DEFAULT '{}'
  );
  CREATE TABLE ai_agent_messages (
    id BIGSERIAL PRIMARY KEY,
    session_id TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    source TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('input', 'output')),
    content TEXT NOT NULL,
    metadata JSONB,
    hidden BOOLEAN NOT NULL DEFAULT FALSE,
    message_kind TEXT,
    CONSTRAINT fk_ai_agent_messages_session
      FOREIGN KEY (session_id) REFERENCES ai_sessions(id) ON DELETE CASCADE
  );
  CREATE TABLE ai_tool_call_file_edits (
    id BIGSERIAL PRIMARY KEY,
    session_id TEXT NOT NULL,
    session_file_id TEXT NOT NULL,
    message_id BIGINT NOT NULL,
    tool_call_item_id TEXT,
    tool_use_id TEXT,
    match_score INTEGER NOT NULL DEFAULT 0,
    match_reason TEXT,
    file_timestamp TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_atcfe_session FOREIGN KEY (session_id) REFERENCES ai_sessions(id) ON DELETE CASCADE,
    CONSTRAINT fk_atcfe_session_file FOREIGN KEY (session_file_id) REFERENCES session_files(id) ON DELETE CASCADE,
    CONSTRAINT fk_atcfe_message FOREIGN KEY (message_id) REFERENCES ai_agent_messages(id) ON DELETE CASCADE
  );
  CREATE TABLE tool_usage_counters (
    tool_name    TEXT NOT NULL,
    mcp_server   TEXT,
    mcp_tool     TEXT,
    provider     TEXT NOT NULL DEFAULT '',
    project_path TEXT NOT NULL DEFAULT '',
    day          TEXT NOT NULL,
    count        INTEGER NOT NULL DEFAULT 0,
    error_count  INTEGER NOT NULL DEFAULT 0,
    first_used   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tool_name, provider, project_path, day)
  );
  CREATE TABLE tracker_items (
    id TEXT PRIMARY KEY,
    issue_number INTEGER,
    issue_key TEXT,
    type TEXT NOT NULL,
    data JSONB NOT NULL,
    workspace TEXT NOT NULL,
    document_path TEXT,
    created TIMESTAMPTZ DEFAULT NOW(),
    updated TIMESTAMPTZ DEFAULT NOW(),
    title TEXT GENERATED ALWAYS AS (data->>'title') STORED,
    status TEXT GENERATED ALWAYS AS (data->>'status') STORED,
    archived BOOLEAN DEFAULT FALSE,
    deleted_at TIMESTAMPTZ
  );
  CREATE TABLE tracker_body_cache (
    item_id TEXT NOT NULL,
    body_version BIGINT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (item_id, body_version)
  );
  CREATE TABLE tracker_type_defs (
    id TEXT PRIMARY KEY,
    workspace TEXT NOT NULL,
    type TEXT NOT NULL,
    model TEXT NOT NULL,
    updated TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
  );
`;

let dataDir: string;
let raw: Pg;
let pg: ReadOnlyDb;

/**
 * Run one panel query on the PGLite database.
 *
 * Args:
 *   name: the query name.
 *   args: the query arguments.
 *   workspace: the workspace path of the calling window (default '/ws').
 *
 * Returns:
 *   the raw rows.
 */
function run(name: string, args: unknown, workspace = '/ws'): Promise<Record<string, unknown>[]> {
  return runPanelDatabaseQuery(pg, name, args, workspace);
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-panel-db-pglite-'));
  raw = new PGlite({ dataDir }) as unknown as Pg;
  await (raw as unknown as { waitReady: Promise<void> }).waitReady;
  await raw.exec(TABLES);
  await seedPanelFixture((sql, params) => raw.query(sql, params), { archivedValue: true });
  pg = {
    queryReadOnly: (sql: string, params?: unknown[], timeoutMs?: number) => queryReadOnly(raw, sql, params, timeoutMs),
  } as ReadOnlyDb;
});

afterAll(async () => {
  await raw.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('panel database queries on real PGLite', () => {
  it('sessions newest returns only the bound workspace and hides archived rows', async () => {
    const r = await run('sessions', { order: 'newest', since: SINCE, includeArchived: false });
    expect(r.map((row) => row.id)).toEqual(['a1']);
  });

  it('sessions newest with includeArchived returns a1 then the older a2', async () => {
    const r = await run('sessions', { order: 'newest', since: SINCE, includeArchived: true });
    expect(r.map((row) => row.id)).toEqual(['a1', 'a2']);
  });

  it('sessions pages by id with the cursor', async () => {
    const first = await run('sessions', { order: 'id', includeArchived: true, limit: 1 });
    expect(first.map((row) => row.id)).toEqual(['a1']);
    const second = await run('sessions', { order: 'id', afterId: 'a1', includeArchived: true, limit: 1 });
    expect(second.map((row) => row.id)).toEqual(['a2']);
  });

  it('sessionById and sessionCount are scoped to the workspace', async () => {
    expect(await run('sessionById', { id: 'a1' })).toHaveLength(1);
    expect(await run('sessionById', { id: 'b1' })).toEqual([]);
    expect(await run('sessionById', { id: 'w1' })).toEqual([]);
    expect(Number((await run('sessionCount', {}))[0].n)).toBe(1);
    expect(Number((await run('sessionCount', { includeArchived: true }))[0].n)).toBe(2);
  });

  it('editedFiles newestSessions returns only the edited rows of the bound workspace', async () => {
    const r = await run('editedFiles', { newestSessions: { since: SINCE, limit: 10 } });
    expect(r.map((row) => `${row.session_id}:${row.file_path}`).sort()).toEqual(['a1:src/a1-b.ts', 'a1:src/a1.ts']);
  });

  it('editedFiles pages by (session_id, file_path) with no row lost or repeated', async () => {
    const first = await run('editedFiles', { afterSessionId: '', afterPath: '', limit: 1 });
    expect(first).toHaveLength(1);
    const second = await run('editedFiles', {
      afterSessionId: String(first[0].session_id),
      afterPath: String(first[0].file_path),
      limit: 1,
    });
    expect(second).toHaveLength(1);
    expect(new Set([first[0].file_path, second[0].file_path])).toEqual(new Set(['src/a1-b.ts', 'src/a1.ts']));
    const third = await run('editedFiles', {
      afterSessionId: String(second[0].session_id),
      afterPath: String(second[0].file_path),
      limit: 1,
    });
    expect(third).toEqual([]);
  });

  it('sessionMessages returns the kinds asked for, returns long text whole, and has exactly five columns', async () => {
    const r = await run('sessionMessages', { sessionId: 'a1', kinds: ['assistant', 'tool'] });
    expect(r.map((row) => Number(row.id))).toEqual([1, 3, 8]);
    expect(String(r[1].content)).toHaveLength(20000);
    expect(Object.keys(r[0]).sort()).toEqual(['content', 'created_at', 'hidden', 'id', 'session_id']);
  });

  it('sessionMessages joins to the session, so another workspace session returns nothing', async () => {
    expect(await run('sessionMessages', { sessionId: 'b1', kinds: ['tool'] }, '/ws')).toEqual([]);
    const other = await run('sessionMessages', { sessionId: 'b1', kinds: ['tool'] }, '/other');
    expect(other.map((row) => Number(row.id))).toEqual([4]);
  });

  it('trackerItems updated returns only live items of the bound workspace', async () => {
    const r = await run('trackerItems', { order: 'updated', includeArchived: true });
    expect(r.map((row) => row.id)).toEqual(['t1', 't2']);
    const visible = await run('trackerItems', { order: 'updated', includeArchived: false });
    expect(visible.map((row) => row.id)).toEqual(['t1']);
  });

  it('trackerItems pages by id with the cursor', async () => {
    const first = await run('trackerItems', { order: 'id', includeArchived: true, limit: 1 });
    expect(first.map((row) => row.id)).toEqual(['t1']);
    const second = await run('trackerItems', { order: 'id', afterId: 't1', includeArchived: true, limit: 1 });
    expect(second.map((row) => row.id)).toEqual(['t2']);
    expect(await run('trackerItems', { order: 'id', afterId: 't2', includeArchived: true, limit: 1 })).toEqual([]);
  });

  it('trackerItemById and trackerItemCount are scoped to the workspace', async () => {
    expect(await run('trackerItemById', { id: 't1' })).toHaveLength(1);
    expect(await run('trackerItemById', { id: 'u1' })).toEqual([]);
    expect(await run('trackerItemById', { id: 't3' })).toEqual([]);
    expect(Number((await run('trackerItemCount', {}))[0].n)).toBe(1);
    expect(Number((await run('trackerItemCount', { includeArchived: true }))[0].n)).toBe(2);
  });

  it('trackerBody returns the newest version, and refuses an item of another workspace', async () => {
    const r = await run('trackerBody', { itemId: 't1' });
    expect(r).toHaveLength(1);
    expect(r[0].content).toBe('new body');
    expect(Number(r[0].body_version)).toBe(2);
    expect(await run('trackerBody', { itemId: 'u1' }, '/ws')).toEqual([]);
    expect((await run('trackerBody', { itemId: 'u1' }, '/other'))[0].content).toBe('other workspace body');
  });

  it('trackerTypeDefs returns only live types of the bound workspace', async () => {
    const r = await run('trackerTypeDefs', {});
    expect(r.map((row) => row.type)).toEqual(['bug']);
  });

  it('never returns the worktree-path session, and two workspaces get different rows for the same args', async () => {
    const ws = await run('sessions', { order: 'newest', since: SINCE, includeArchived: true }, '/ws');
    expect(ws.map((row) => row.id)).not.toContain('w1');
    const other = await run('sessions', { order: 'newest', since: SINCE, includeArchived: true }, '/other');
    expect(other.map((row) => row.id)).toEqual(['b1']);
    const wsItems = await run('trackerItems', { order: 'updated', includeArchived: true }, '/ws');
    const otherItems = await run('trackerItems', { order: 'updated', includeArchived: true }, '/other');
    expect(wsItems.map((row) => row.id)).toEqual(['t1', 't2']);
    expect(otherItems.map((row) => row.id)).toEqual(['u1']);
  });
});
