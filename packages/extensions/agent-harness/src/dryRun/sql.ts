/**
 * The two database queries of the dry run, and the shapes of the rows they return.
 *
 * Both statements use plain SQL with no PGLite-only syntax, so they keep working when
 * storage moves to SQLite. The messages query runs once per Claude Code session
 * instead of one `ANY` query for all sessions, because `ANY` is PGLite-only.
 */

/**
 * Lists the newest sessions of one workspace.
 * `$1` is the workspace path. `$2` is the number of sessions (20 by default, 200 at most).
 */
export const SESSIONS_SQL = `SELECT id, title, provider, created_at
FROM ai_sessions
WHERE workspace_id = $1
ORDER BY created_at DESC
LIMIT $2`;

/**
 * Lists the assistant and tool messages of one session, oldest first.
 * `$1` is the session id. `$2` is the message limit (5000).
 * A message with text beside a `tool_use` block is stored as `assistant`. A message
 * that holds only `tool_use` blocks and no text is stored as `tool`
 * (`searchableTextExtractor.ts`, the `sawTool` branch of `extractClaudeCodeOutput`), so
 * the query has to ask for both kinds. The `tool` kind also holds the bulky tool
 * results, but the kind alone cannot tell them apart from the calls. The panel keeps
 * memory low by checking one session at a time, not by leaving `tool` out.
 */
export const MESSAGES_SQL = `SELECT id, session_id, created_at, content, hidden
FROM ai_agent_messages
WHERE session_id = $1 AND message_kind IN ('assistant', 'tool')
ORDER BY id ASC
LIMIT $2`;

/** One row of `SESSIONS_SQL`. */
export interface SessionRow {
  /** The session id. */
  id: string;
  /** The session title. */
  title: string;
  /** The provider, such as `claude-code` or `codex`. Only `claude-code` sessions are checked. */
  provider: string;
  /** When the session started. PGLite may return text or a `Date`. */
  created_at: string | Date;
}

/** One row of `MESSAGES_SQL`. */
export interface MessageRow {
  /** The message id. PGLite may return a number or text, so no code does arithmetic on it. */
  id: number | string;
  /** The id of the session that holds the message. */
  session_id: string;
  /** The message time. PGLite may return text or a `Date`. */
  created_at: string | Date;
  /** The message as JSON text. A JSON column may also arrive as an object. */
  content: string;
  /** Whether the message is hidden. `true` or `1` means hidden; `false`, `0` or null means shown. */
  hidden: boolean | number | null;
}
