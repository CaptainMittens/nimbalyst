/**
 * Shared fixture for the panel database scope tests (SQLite and PGLite).
 *
 * This file is not a test file, so vitest does not run it. Both engine tests
 * import it. It adds the rows the panel queries need on top of the backend
 * fixture.
 */

import { seedScopeFixture, type SeedExec } from './backendDatabaseScopeFixture';

/**
 * Fill the tables with the panel fixture.
 *
 * It first runs `seedScopeFixture`. That gives sessions a1 ('/ws'), b1
 * ('/other') and w1 ('/ws_worktrees/feat'), message ids 1 to 7, and one
 * 'edited' file row per session.
 *
 * Then it adds:
 * - An archived session `a2` in '/ws', older than `a1`.
 * - Message id 8 (an 'assistant' message) for `a1`.
 * - Two more file rows for `a1`: `f-a1-b` ('edited') and `f-a1-ref` ('referenced').
 * - Tracker items `t1` (bug), `t2` (archived task) and `t3` (deleted task) in
 *   '/ws', and `u1` (bug) in '/other'.
 * - Body versions for `t1` (1 and 2) and `u1` (1).
 * - Type definitions: '/ws::bug', '/other::epic' and a deleted '/ws::old'.
 *
 * Args:
 *   exec: runs one SQL statement with `$1`-style parameters.
 *   opts: `archivedValue` is the "archived" value for this engine: `1` for
 *     SQLite, `true` for PGLite.
 *
 * Returns:
 *   a promise that resolves when every row is stored.
 */
export async function seedPanelFixture(
  exec: SeedExec,
  opts: { archivedValue: boolean | number },
): Promise<void> {
  await seedScopeFixture(exec);

  const at = '2026-11-28T10:00:00.000Z';
  const older = '2026-11-27T10:00:00.000Z';

  // An archived session that is older than a1.
  await exec(
    `INSERT INTO ai_sessions (id, workspace_id, provider, title, created_at, updated_at, is_archived)
     VALUES ($1, $2, 'claude-code', $3, $4, $4, $5)`,
    ['a2', '/ws', 'session a2', older, opts.archivedValue],
  );

  // A third 'assistant' message for a1, so kinds ['assistant','tool'] returns ids 1, 3, 8.
  await exec(
    `INSERT INTO ai_agent_messages (id, session_id, created_at, source, direction, content, message_kind)
     VALUES ($1, $2, $3, 'claude-code', 'output', $4, 'assistant')`,
    [8, 'a1', at, 'assistant a1'],
  );

  // More file rows for a1: one more 'edited' row and one 'referenced' row.
  const extraFiles: Array<[string, string, string]> = [
    ['f-a1-b', 'src/a1-b.ts', 'edited'],
    ['f-a1-ref', 'src/a1-ref.ts', 'referenced'],
  ];
  for (const [id, filePath, linkType] of extraFiles) {
    await exec(
      `INSERT INTO session_files (id, session_id, workspace_id, file_path, link_type, timestamp)
       VALUES ($1, 'a1', '/ws', $2, $3, $4)`,
      [id, filePath, linkType, at],
    );
  }

  // Tracker items. Only the archived task passes the archived value, so the other rows use the column default.
  const items: Array<{
    id: string;
    type: string;
    workspace: string;
    data: string;
    updated: string;
    archived?: boolean | number;
    deletedAt?: string;
  }> = [
    { id: 't1', type: 'bug', workspace: '/ws', data: '{"title":"Bug one","status":"open"}', updated: at },
    { id: 't2', type: 'task', workspace: '/ws', data: '{"title":"Task two","status":"open"}', updated: older, archived: opts.archivedValue },
    { id: 't3', type: 'task', workspace: '/ws', data: '{"title":"Task three","status":"open"}', updated: older, deletedAt: at },
    { id: 'u1', type: 'bug', workspace: '/other', data: '{"title":"Other bug","status":"open"}', updated: at },
  ];
  for (const item of items) {
    await exec(
      `INSERT INTO tracker_items (id, issue_number, type, data, workspace, created, updated, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [item.id, null, item.type, item.data, item.workspace, item.updated, item.updated, item.deletedAt ?? null],
    );
    if (item.archived !== undefined) {
      await exec('UPDATE tracker_items SET archived = $1 WHERE id = $2', [item.archived, item.id]);
    }
  }

  const bodies: Array<[string, number, string]> = [
    ['t1', 1, 'old body'],
    ['t1', 2, 'new body'],
    ['u1', 1, 'other workspace body'],
  ];
  for (const [itemId, version, content] of bodies) {
    await exec(
      'INSERT INTO tracker_body_cache (item_id, body_version, content) VALUES ($1, $2, $3)',
      [itemId, version, content],
    );
  }

  const typeDefs: Array<[string, string, string, string, string | null]> = [
    ['/ws::bug', '/ws', 'bug', '{"displayName":"Bug"}', null],
    ['/other::epic', '/other', 'epic', '{"displayName":"Epic"}', null],
    ['/ws::old', '/ws', 'old', '{"displayName":"Old"}', at],
  ];
  for (const [id, workspace, type, model, deletedAt] of typeDefs) {
    await exec(
      `INSERT INTO tracker_type_defs (id, workspace, type, model, updated, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, workspace, type, model, at, deletedAt],
    );
  }
}
