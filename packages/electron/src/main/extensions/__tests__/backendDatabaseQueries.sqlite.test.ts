// @vitest-environment node
/**
 * Scope proof for the backend database queries on a real SQLite database.
 *
 * The database uses the real schema folder, so every column and index is the
 * one the app ships. The fixture holds three workspaces. Each query must
 * return rows of the workspace `/ws` only.
 *
 * The fixture lives in `backendDatabaseScopeFixture.ts`, which the PGLite test also uses.
 */

import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', async () => ({
  app: {
    getPath: (await import('../../../../test-stubs/privateUserData')).testApp.getPath,
    getName: vi.fn(() => 'test-app'),
    getVersion: vi.fn(() => '1.0.0'),
    on: vi.fn(),
  },
}));

import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { runBackendDatabaseQuery } from '../backendDatabaseQueries';
import { seedScopeFixture } from './backendDatabaseScopeFixture';

const SCHEMA_DIR = path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas');

let tmp: string;
let sqlite: SQLiteDatabase;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-backend-db-scope-'));
  sqlite = new SQLiteDatabase({
    dbDir: path.join(tmp, 'sqlite-db'),
    schemaDir: SCHEMA_DIR,
    slowQueryThresholdMs: 1000,
    sampleRate: 0,
  });
  await sqlite.initialize();
  await seedScopeFixture((sql, params) => sqlite.query(sql, params));
});

afterAll(async () => {
  await sqlite.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('backend database queries on real SQLite', () => {
  it('messages returns only the bound workspace, with two kinds through = ANY on the read-only path', async () => {
    const r = await runBackendDatabaseQuery(sqlite, 'messages', { since: '2026-01-01T00:00:00Z', kinds: ['tool', 'user'] }, '/ws');
    expect(new Set(r.rows.map((row) => row.sessionId))).toEqual(new Set(['a1']));
    expect(r.rows).toHaveLength(3);
  });

  it('sessions, toolUsage and fileEdits return only the bound workspace', async () => {
    expect((await runBackendDatabaseQuery(sqlite, 'sessions', { updatedSince: '2026-01-01T00:00:00Z' }, '/ws')).rows.map((r) => r.id)).toEqual(['a1']);
    const usage = (await runBackendDatabaseQuery(sqlite, 'toolUsage', { day: '2026-11-28' }, '/ws')).rows;
    expect(usage).toHaveLength(1);
    // The three workspaces hold counts 4, 5 and 6. Only 4 belongs to /ws.
    expect(usage[0].count).toBe(4);
    expect((await runBackendDatabaseQuery(sqlite, 'fileEdits', { since: '2026-01-01T00:00:00Z' }, '/ws')).rows.map((r) => r.sessionId)).toEqual(['a1']);
  });

  it('leaves out a session whose workspace_id is a worktree path (same rule as get_tool_failures)', async () => {
    const r = await runBackendDatabaseQuery(sqlite, 'sessions', { updatedSince: '2026-01-01T00:00:00Z' }, '/ws');
    expect(r.rows.map((row) => row.id)).not.toContain('w1');
  });

  it('cuts long content to 16384 characters and reports the full length', async () => {
    const r = await runBackendDatabaseQuery(sqlite, 'messages', { since: '2026-01-01T00:00:00Z' }, '/ws');
    const long = r.rows.find((row) => row.contentLength === 20000)!;
    expect(long.content).toHaveLength(16384);
  });

  it('pages with afterId and the cap', async () => {
    const first = await runBackendDatabaseQuery(sqlite, 'messages', { since: '2026-01-01T00:00:00Z', kinds: ['tool', 'user'], limit: 2 }, '/ws');
    expect(first.more).toBe(true);
    const second = await runBackendDatabaseQuery(sqlite, 'messages', { since: '2026-01-01T00:00:00Z', kinds: ['tool', 'user'], limit: 2, afterId: first.nextAfterId as number }, '/ws');
    expect(second.rows).toHaveLength(1);
    expect(second.more).toBe(false);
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
      await sqlite.query(
        `INSERT INTO tool_usage_counters (tool_name, provider, project_path, day, count, error_count) VALUES ($1, $2, $3, $4, 1, 0)`,
        [tool, provider, workspace, day],
      );
    }
    const seen: Array<[string, string]> = [];
    let afterId: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await runBackendDatabaseQuery(sqlite, 'toolUsage', { day, limit: 2, ...(afterId === undefined ? {} : { afterId }) }, '/ws');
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

  it('queryReadOnly itself refuses a write statement', async () => {
    await expect(sqlite.queryReadOnly('DELETE FROM ai_sessions')).rejects.toThrow();
    expect((await sqlite.query('SELECT COUNT(*) AS n FROM ai_sessions')).rows[0]).toMatchObject({ n: 3 });
  });
});
