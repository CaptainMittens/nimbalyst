/**
 * The fixed list of database reads a panel can run (`host.data.read`).
 *
 * A panel sends a query name and small arguments. It never sends SQL and never
 * sends a workspace. This file holds the SQL texts, checks the arguments, and
 * binds `$1` to the workspace of the window that asked.
 *
 * Every text filters on `$1`, and the host fills `$1` from its own window
 * state, so nothing in the arguments can widen the scope. The rows come back
 * raw (table column names), in the same shape the old free-SQL reads returned.
 * Both SQLite and PGLite run every text, so the SQL stays portable: no
 * `data->'key'`, no `NOW() - INTERVAL`, no boolean parameters.
 */
import { z } from 'zod';
import {
  BACKEND_DATABASE_TIMEOUT_MS,
  BackendDatabaseQueryError,
  type BuiltQuery,
  type ReadOnlyDb,
} from './backendDatabaseQueries';
import { logger } from '../utils/logger';

/** Most rows the newest-first reads (`sessions` newest, `trackerItems` updated, `editedFiles` newestSessions) return. */
const NEWEST_MAX_ROWS = 1000;
/**
 * Most rows one id-cursor page returns. The project graph scheduler grows a
 * page up to 4000 rows, and the old free-SQL reads had no cap, so this stays
 * above 4000.
 */
const PAGE_MAX_ROWS = 5000;
/** Rows an id-cursor page returns when the panel names no limit. */
const PAGE_DEFAULT_ROWS = 1000;
/** Most rows one `sessionMessages` call returns. */
const MESSAGE_MAX_ROWS = 5000;
/** Rows a `sessionMessages` call returns when the panel names no limit. */
const MESSAGE_DEFAULT_ROWS = 500;
/** Longest id or cursor text a panel can send. */
const ID_CHARS = 256;

/** The session columns. They match what the project graph read before. */
const SESSION_COLUMNS = `id, title, provider, model, status, session_type, agent_role,
       worktree_id, created_at, updated_at, last_activity, metadata, is_archived`;

/** The tracker item columns. They match what the project graph read before. */
const TRACKER_COLUMNS = `id, issue_number, issue_key, type, data, document_path,
       title, status, created, updated, archived`;

/**
 * Every SQL text, keyed by query form. Each runs on both SQLite and PGLite.
 *
 * The archived switch is a parameter (0 or 1), not text pasted into the SQL:
 * `($n = 1 OR COALESCE(col, false) = false)`. `is_archived` is a boolean on
 * PGLite and 0 or 1 on SQLite. Comparing to the SQL literal `false` is the one
 * form both accept.
 */
export const PANEL_DATABASE_SQL = {
  // $1 workspace, $2 since, $3 includeArchived (0/1), $4 limit
  sessionsNewest: `SELECT ${SESSION_COLUMNS}
FROM ai_sessions
WHERE workspace_id = $1 AND created_at > $2 AND ($3 = 1 OR COALESCE(is_archived, false) = false)
ORDER BY created_at DESC
LIMIT $4`,
  // $1 workspace, $2 afterId, $3 includeArchived (0/1), $4 limit
  sessionsById: `SELECT ${SESSION_COLUMNS}
FROM ai_sessions
WHERE workspace_id = $1 AND id > $2 AND ($3 = 1 OR COALESCE(is_archived, false) = false)
ORDER BY id ASC
LIMIT $4`,
  // $1 workspace, $2 id
  sessionById: `SELECT ${SESSION_COLUMNS}
FROM ai_sessions
WHERE workspace_id = $1 AND id = $2
LIMIT 1`,
  // $1 workspace, $2 includeArchived (0/1)
  sessionCount: `SELECT COUNT(*) AS n
FROM ai_sessions
WHERE workspace_id = $1 AND ($2 = 1 OR COALESCE(is_archived, false) = false)`,
  // $1 workspace, $2 since, $3 limit. The files of the N newest sessions.
  editedFilesNewest: `SELECT sf.session_id, sf.file_path
FROM session_files sf
JOIN (
  SELECT id FROM ai_sessions
  WHERE workspace_id = $1 AND created_at > $2
  ORDER BY created_at DESC
  LIMIT $3
) s ON s.id = sf.session_id
WHERE sf.workspace_id = $1 AND sf.link_type = 'edited'`,
  // $1 workspace, $2 afterSessionId, $3 afterPath, $4 limit.
  // Row-value keyset over (session_id, file_path). Both backends support it.
  editedFilesPage: `SELECT session_id, file_path
FROM session_files
WHERE workspace_id = $1 AND link_type = 'edited' AND (session_id, file_path) > ($2, $3)
ORDER BY session_id ASC, file_path ASC
LIMIT $4`,
  // $1 workspace, $2 sessionId, $3 kinds, $4 limit.
  // The join to ai_sessions makes the session prove it belongs to $1.
  sessionMessages: `SELECT m.id, m.session_id, m.created_at, substr(m.content, 1, 16384) AS content, m.hidden
FROM ai_agent_messages m JOIN ai_sessions s ON s.id = m.session_id
WHERE s.workspace_id = $1 AND m.session_id = $2 AND m.message_kind = ANY($3)
ORDER BY m.id ASC
LIMIT $4`,
  // $1 workspace, $2 includeArchived (0/1), $3 limit
  trackerItemsUpdated: `SELECT ${TRACKER_COLUMNS}
FROM tracker_items
WHERE workspace = $1 AND deleted_at IS NULL AND ($2 = 1 OR COALESCE(archived, false) = false)
ORDER BY updated DESC NULLS LAST
LIMIT $3`,
  // $1 workspace, $2 afterId, $3 includeArchived (0/1), $4 limit
  trackerItemsById: `SELECT ${TRACKER_COLUMNS}
FROM tracker_items
WHERE workspace = $1 AND deleted_at IS NULL AND id > $2 AND ($3 = 1 OR COALESCE(archived, false) = false)
ORDER BY id ASC
LIMIT $4`,
  // $1 workspace, $2 id
  trackerItemById: `SELECT ${TRACKER_COLUMNS}
FROM tracker_items
WHERE workspace = $1 AND id = $2 AND deleted_at IS NULL
LIMIT 1`,
  // $1 workspace, $2 includeArchived (0/1)
  trackerItemCount: `SELECT COUNT(*) AS n
FROM tracker_items
WHERE workspace = $1 AND deleted_at IS NULL AND ($2 = 1 OR COALESCE(archived, false) = false)`,
  // $1 workspace, $2 itemId. The join to tracker_items makes the item prove it belongs to $1.
  trackerBody: `SELECT b.content, b.body_version
FROM tracker_body_cache b JOIN tracker_items t ON t.id = b.item_id
WHERE t.workspace = $1 AND b.item_id = $2
ORDER BY b.body_version DESC
LIMIT 1`,
  // $1 workspace
  trackerTypeDefs: `SELECT type, model, deleted_at
FROM tracker_type_defs
WHERE workspace = $1 AND deleted_at IS NULL`,
} as const;

/** The names of the SQL texts. */
type SqlKey = keyof typeof PANEL_DATABASE_SQL;

// Argument schemas. Each object is strict, so an unknown key (a smuggled
// `workspacePath`, for one) is an error.
const idText = z.string().min(1).max(ID_CHARS);
const cursorText = z.string().max(ID_CHARS).default('');
const isoDateTime = z.iso.datetime({ offset: true });
const includeArchived = z.boolean().default(false);
const newestLimit = z.number().int().min(1).max(NEWEST_MAX_ROWS).default(NEWEST_MAX_ROWS);
const pageLimit = z.number().int().min(1).max(PAGE_MAX_ROWS).default(PAGE_DEFAULT_ROWS);

const ARG_SCHEMAS = {
  sessions: z.discriminatedUnion('order', [
    z.object({ order: z.literal('newest'), since: isoDateTime, includeArchived, limit: newestLimit }).strict(),
    z.object({ order: z.literal('id'), afterId: cursorText, includeArchived, limit: pageLimit }).strict(),
  ]),
  sessionById: z.object({ id: idText }).strict(),
  sessionCount: z.object({ includeArchived }).strict(),
  editedFiles: z.union([
    z
      .object({
        newestSessions: z.object({ since: isoDateTime, limit: z.number().int().min(1).max(NEWEST_MAX_ROWS) }).strict(),
      })
      .strict(),
    z.object({ afterSessionId: cursorText, afterPath: z.string().max(4096).default(''), limit: pageLimit }).strict(),
  ]),
  sessionMessages: z
    .object({
      sessionId: idText,
      kinds: z.array(z.enum(['assistant', 'tool'])).min(1).max(2),
      limit: z.number().int().min(1).max(MESSAGE_MAX_ROWS).default(MESSAGE_DEFAULT_ROWS),
    })
    .strict(),
  trackerItems: z.discriminatedUnion('order', [
    z.object({ order: z.literal('updated'), includeArchived, limit: newestLimit }).strict(),
    z.object({ order: z.literal('id'), afterId: cursorText, includeArchived, limit: pageLimit }).strict(),
  ]),
  trackerItemById: z.object({ id: idText }).strict(),
  trackerItemCount: z.object({ includeArchived }).strict(),
  trackerBody: z.object({ itemId: idText }).strict(),
  trackerTypeDefs: z.object({}).strict(),
} as const;

/** The checked arguments of one query: the output type of its schema. */
type ArgsOf<Q extends keyof typeof ARG_SCHEMAS> = z.output<(typeof ARG_SCHEMAS)[Q]>;

/** Say whether a value is one of the query names. */
function isQueryName(name: unknown): name is keyof typeof ARG_SCHEMAS {
  return typeof name === 'string' && Object.hasOwn(ARG_SCHEMAS, name);
}

/** Turn a boolean switch into the 0 or 1 that both databases bind the same way. */
function flag(on: boolean): number {
  return Number(on);
}

/**
 * Check the arguments and build the SQL parameters.
 * `$1` is always the workspace path from the host, never a value from `args`.
 *
 * Args:
 *   name: the query name the panel sent (not yet checked).
 *   args: the arguments the panel sent (not yet checked).
 *   workspacePath: the workspace of the calling window, from the host.
 *
 * Returns:
 *   the SQL text, its parameters and the page size.
 *
 * Raises:
 *   BackendDatabaseQueryError: for a blank workspace, an unknown name, or bad arguments.
 */
export function buildPanelDatabaseQuery(name: unknown, args: unknown, workspacePath: string): BuiltQuery {
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '') {
    throw new BackendDatabaseQueryError('no workspace path');
  }
  if (!isQueryName(name)) {
    throw new BackendDatabaseQueryError(`unknown query ${JSON.stringify(String(name))}`);
  }
  const parsed = ARG_SCHEMAS[name].safeParse(args ?? {});
  if (!parsed.success) {
    throw new BackendDatabaseQueryError(`bad arguments for ${name}: ${z.prettifyError(parsed.error)}`);
  }
  const make = (key: SqlKey, params: unknown[], limit: number): BuiltQuery => ({
    sql: PANEL_DATABASE_SQL[key],
    params: [workspacePath, ...params],
    limit,
  });
  switch (name) {
    case 'sessions': {
      const a = parsed.data as ArgsOf<'sessions'>;
      if (a.order === 'newest') {
        return make('sessionsNewest', [new Date(a.since).toISOString(), flag(a.includeArchived), a.limit], a.limit);
      }
      return make('sessionsById', [a.afterId, flag(a.includeArchived), a.limit], a.limit);
    }
    case 'sessionById':
      return make('sessionById', [(parsed.data as ArgsOf<'sessionById'>).id], 1);
    case 'sessionCount':
      return make('sessionCount', [flag((parsed.data as ArgsOf<'sessionCount'>).includeArchived)], 1);
    case 'editedFiles': {
      const a = parsed.data as ArgsOf<'editedFiles'>;
      if ('newestSessions' in a) {
        const n = a.newestSessions;
        return make('editedFilesNewest', [new Date(n.since).toISOString(), n.limit], n.limit);
      }
      return make('editedFilesPage', [a.afterSessionId, a.afterPath, a.limit], a.limit);
    }
    case 'sessionMessages': {
      const a = parsed.data as ArgsOf<'sessionMessages'>;
      return make('sessionMessages', [a.sessionId, a.kinds, a.limit], a.limit);
    }
    case 'trackerItems': {
      const a = parsed.data as ArgsOf<'trackerItems'>;
      if (a.order === 'updated') {
        return make('trackerItemsUpdated', [flag(a.includeArchived), a.limit], a.limit);
      }
      return make('trackerItemsById', [a.afterId, flag(a.includeArchived), a.limit], a.limit);
    }
    case 'trackerItemById':
      return make('trackerItemById', [(parsed.data as ArgsOf<'trackerItemById'>).id], 1);
    case 'trackerItemCount':
      return make('trackerItemCount', [flag((parsed.data as ArgsOf<'trackerItemCount'>).includeArchived)], 1);
    case 'trackerBody':
      return make('trackerBody', [(parsed.data as ArgsOf<'trackerBody'>).itemId], 1);
    case 'trackerTypeDefs':
      return make('trackerTypeDefs', [], Number.MAX_SAFE_INTEGER);
  }
}

/**
 * Run one named query through the read-only database facade and return the raw rows.
 * Every failure, including a database error, is a `BackendDatabaseQueryError`.
 *
 * Args:
 *   db: the read-only database facade.
 *   name: the query name the panel sent (not yet checked).
 *   args: the arguments the panel sent (not yet checked).
 *   workspacePath: the workspace of the calling window, from the host.
 *
 * Returns:
 *   the rows, in the column names of the tables.
 */
export async function runPanelDatabaseQuery(
  db: ReadOnlyDb,
  name: unknown,
  args: unknown,
  workspacePath: string,
): Promise<Record<string, unknown>[]> {
  const built = buildPanelDatabaseQuery(name, args, workspacePath);
  try {
    const raw = await db.queryReadOnly<Record<string, unknown>>(built.sql, built.params, BACKEND_DATABASE_TIMEOUT_MS);
    return raw.rows;
  } catch (err) {
    // The caller gets a fixed text. The database detail (table and column names) stays in the log.
    logger.main.error(`[panelDatabaseQueries] ${String(name)} failed:`, err);
    throw new BackendDatabaseQueryError(`${String(name)} failed`);
  }
}
