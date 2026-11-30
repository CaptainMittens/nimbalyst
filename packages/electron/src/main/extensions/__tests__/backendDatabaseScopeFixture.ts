/**
 * Shared fixture for the backend database scope tests (SQLite and PGLite).
 *
 * This file is not a test file, so vitest does not run it. Both engine tests
 * import it. Importing one test file from the other would run its tests twice.
 */

/** Runs one statement with `$1`-style parameters. */
export type SeedExec = (sql: string, params?: unknown[]) => Promise<unknown>;

/**
 * Fill the five tables with the scope fixture.
 *
 * Workspace `/ws` has session `a1`, workspace `/other` has `b1`, and the
 * worktree path `/ws_worktrees/feat` has `w1`. Each session has one `tool`
 * message and one `user` message. Session `a1` also has one 20000-character
 * `tool` message. Each session has one tool-usage row, one file row and one
 * file-edit row. All times are fixed dates in November 2026.
 *
 * The three tool-usage rows have different counts (4, 5 and 6). A test that
 * reads the count can then tell which workspace a row came from.
 *
 * The caller passes a function that runs one SQL statement with `$1`-style
 * parameters. The returned promise resolves when every row is stored.
 */
export async function seedScopeFixture(exec: SeedExec): Promise<void> {
  const at = '2026-11-28T10:00:00.000Z';
  const sessions: Array<[string, string]> = [
    ['a1', '/ws'],
    ['b1', '/other'],
    ['w1', '/ws_worktrees/feat'],
  ];
  for (const [id, workspace] of sessions) {
    await exec(
      `INSERT INTO ai_sessions (id, workspace_id, provider, title, created_at, updated_at)
       VALUES ($1, $2, 'claude-code', $3, $4, $4)`,
      [id, workspace, `session ${id}`, at],
    );
  }

  // Message ids are fixed so the paging test can count on the order.
  const messages: Array<[number, string, string, string, string]> = [
    [1, 'a1', 'tool', 'output', 'tool output a1'],
    [2, 'a1', 'user', 'input', 'user text a1'],
    [3, 'a1', 'tool', 'output', 'x'.repeat(20000)],
    [4, 'b1', 'tool', 'output', 'tool output b1'],
    [5, 'b1', 'user', 'input', 'user text b1'],
    [6, 'w1', 'tool', 'output', 'tool output w1'],
    [7, 'w1', 'user', 'input', 'user text w1'],
  ];
  for (const [id, sessionId, kind, direction, content] of messages) {
    await exec(
      `INSERT INTO ai_agent_messages (id, session_id, created_at, source, direction, content, message_kind)
       VALUES ($1, $2, $3, 'claude-code', $4, $5, $6)`,
      [id, sessionId, at, direction, content, kind],
    );
  }

  const toolCount: Record<string, number> = { '/ws': 4, '/other': 5, '/ws_worktrees/feat': 6 };
  for (const [sessionId, workspace] of sessions) {
    await exec(
      `INSERT INTO tool_usage_counters (tool_name, provider, project_path, day, count, error_count)
       VALUES ('Read', 'claude-code', $1, '2026-11-28', $2, 1)`,
      [workspace, toolCount[workspace]],
    );
    await exec(
      `INSERT INTO session_files (id, session_id, workspace_id, file_path, link_type, timestamp)
       VALUES ($1, $2, $3, $4, 'edited', $5)`,
      [`f-${sessionId}`, sessionId, workspace, `src/${sessionId}.ts`, at],
    );
  }

  // Each edit points at the first message of its own session.
  const firstMessage: Record<string, number> = { a1: 1, b1: 4, w1: 6 };
  for (const [sessionId] of sessions) {
    await exec(
      `INSERT INTO ai_tool_call_file_edits (session_id, session_file_id, message_id, tool_use_id, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [sessionId, `f-${sessionId}`, firstMessage[sessionId], `tu-${sessionId}`, at],
    );
  }
}
