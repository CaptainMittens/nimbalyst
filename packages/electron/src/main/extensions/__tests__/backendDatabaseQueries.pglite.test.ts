// @vitest-environment node
/**
 * Scope proof for the backend database queries on a real PGLite database.
 *
 * The five tables use trimmed copies of the PGLite table text in
 * `database/worker.js`: only the columns the queries and the fixture use.
 * The read-only wrapper is the one in `database/__tests__/queryReadOnly.test.ts`.
 * The fixture comes from `backendDatabaseScopeFixture.ts`.
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { runBackendDatabaseQuery, type ReadOnlyDb } from '../backendDatabaseQueries';
import { seedScopeFixture } from './backendDatabaseScopeFixture';

interface Pg {
  exec(sql: string): Promise<unknown>;
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: Pg) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Run one statement in a READ ONLY transaction, as `queryReadOnly` in the PGLite database worker does. */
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
`;

let dataDir: string;
let raw: Pg;
let pg: ReadOnlyDb & { queryReadOnly(sql: string): Promise<{ rows: unknown[] }> };

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-backend-db-pglite-'));
  raw = new PGlite({ dataDir }) as unknown as Pg;
  await (raw as unknown as { waitReady: Promise<void> }).waitReady;
  await raw.exec(TABLES);
  await seedScopeFixture((sql, params) => raw.query(sql, params));
  pg = {
    queryReadOnly: (sql: string, params?: unknown[], timeoutMs?: number) => queryReadOnly(raw, sql, params, timeoutMs),
  } as typeof pg;
});

afterAll(async () => {
  await raw.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('backend database queries on real PGLite', () => {
  it('messages returns only the bound workspace, with two kinds through = ANY', async () => {
    const r = await runBackendDatabaseQuery(pg, 'messages', { since: '2026-01-01T00:00:00Z', kinds: ['tool', 'user'] }, '/ws');
    expect(new Set(r.rows.map((row) => row.sessionId))).toEqual(new Set(['a1']));
    expect(r.rows).toHaveLength(3);
  });

  it('sessions, toolUsage and fileEdits return only the bound workspace', async () => {
    expect((await runBackendDatabaseQuery(pg, 'sessions', { updatedSince: '2026-01-01T00:00:00Z' }, '/ws')).rows.map((r) => r.id)).toEqual(['a1']);
    const usage = (await runBackendDatabaseQuery(pg, 'toolUsage', { day: '2026-11-28' }, '/ws')).rows;
    expect(usage).toHaveLength(1);
    // The three workspaces hold counts 4, 5 and 6. Only 4 belongs to /ws.
    expect(usage[0].count).toBe(4);
    expect((await runBackendDatabaseQuery(pg, 'fileEdits', { since: '2026-01-01T00:00:00Z' }, '/ws')).rows.map((r) => r.sessionId)).toEqual(['a1']);
  });

  it('maps PGLite types (Date, boolean, JSONB, BIGSERIAL) to the row shape of the SDK', async () => {
    const [row] = (await runBackendDatabaseQuery(pg, 'messages', { since: '2026-01-01T00:00:00Z', limit: 1 }, '/ws')).rows;
    expect(typeof row.id).toBe('number');
    expect(row.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(typeof row.hidden).toBe('boolean');
  });


  it('pages toolUsage with the cursor to the end, with no row repeated or lost, including empty-string names', async () => {
    const day = '2026-11-27';
    const rows: Array<[string, string, string]> = [
      ['', '', '/ws'],
      ['', 'p1', '/ws'],
      ['Edit', 'claude-code', '/ws'],
      ['Read', 'claude-code', '/ws'],
      ['Aaa', 'claude-code', '/other'],
    ];
    for (const [tool, provider, workspace] of rows) {
      await raw.query(
        `INSERT INTO tool_usage_counters (tool_name, provider, project_path, day, count, error_count) VALUES ($1, $2, $3, $4, 1, 0)`,
        [tool, provider, workspace, day],
      );
    }
    const seen: Array<[string, string]> = [];
    let afterId: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await runBackendDatabaseQuery(pg, 'toolUsage', { day, limit: 2, ...(afterId === undefined ? {} : { afterId }) }, '/ws');
      seen.push(...r.rows.map((row): [string, string] => [row.toolName, row.provider]));
      if (!r.more) {
        expect(r.nextAfterId).toBeNull();
        break;
      }
      expect(typeof r.nextAfterId).toBe('string');
      afterId = r.nextAfterId as string;
    }
    expect(seen).toEqual([
      ['', ''],
      ['', 'p1'],
      ['Edit', 'claude-code'],
      ['Read', 'claude-code'],
    ]);
  });

  it('the READ ONLY transaction refuses a write statement', async () => {
    await expect(pg.queryReadOnly('DELETE FROM ai_sessions')).rejects.toThrow(/read-only/);
  });
});
