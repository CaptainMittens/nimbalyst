// @vitest-environment node
/**
 * Scope proof for the panel database queries on a real SQLite database.
 *
 * The database uses the real schema folder, so every column and index is the
 * one the app ships. The fixture holds three workspaces. Each query must
 * return rows of the workspace `/ws` only.
 *
 * The fixture lives in `panelDatabaseScopeFixture.ts`, which the PGLite test also uses.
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
import { runPanelDatabaseQuery } from '../panelDatabaseQueries';
import { seedPanelFixture } from './panelDatabaseScopeFixture';

const SCHEMA_DIR = path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas');
const SINCE = '2026-01-01T00:00:00Z';

let tmp: string;
let sqlite: SQLiteDatabase;

/**
 * Run one panel query on the SQLite database.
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
  return runPanelDatabaseQuery(sqlite, name, args, workspace);
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-panel-db-scope-'));
  sqlite = new SQLiteDatabase({
    dbDir: path.join(tmp, 'sqlite-db'),
    schemaDir: SCHEMA_DIR,
    slowQueryThresholdMs: 1000,
    sampleRate: 0,
  });
  await sqlite.initialize();
  await seedPanelFixture((sql, params) => sqlite.query(sql, params), { archivedValue: 1 });
});

afterAll(async () => {
  await sqlite.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('panel database queries on real SQLite', () => {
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
