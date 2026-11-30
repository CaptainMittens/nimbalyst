/**
 * The fixed list of database queries a backend module can run.
 *
 * A module sends a query name and arguments. It never sends SQL. This file
 * holds the four SQL texts, checks the arguments, binds `$1` to the workspace
 * the module belongs to, and turns raw rows into the public row types.
 *
 * Every text filters on `$1`. The host fills `$1` from its own runtime
 * context, so nothing in the arguments can widen the scope.
 */
import { z } from 'zod';
import type {
  BackendDatabaseQueryName,
  BackendDatabaseResult,
  BackendDatabaseRows,
} from '@nimbalyst/extension-sdk';
import { logger } from '../utils/logger';

/** Most rows one call returns. */
export const BACKEND_DATABASE_MAX_ROWS = 500;
/** Time limit for one query, in milliseconds. */
export const BACKEND_DATABASE_TIMEOUT_MS = 5000;
/** Longest message text one row carries. Keep in step with `substr` in the messages SQL. */
export const BACKEND_DATABASE_CONTENT_CHARS = 16384;
/** Longest session title one row carries. A longer title is cut. */
export const BACKEND_DATABASE_TITLE_CHARS = 500;
/**
 * Longest metadata one row carries, counted in characters of its JSON text.
 * A cut JSON text cannot be read back, so metadata over this size becomes `{}`.
 */
export const BACKEND_DATABASE_METADATA_CHARS = 4096;
/** Longest `afterId` text a session cursor can carry. */
const SESSION_CURSOR_CHARS = 64;
/** Longest `afterId` text a toolUsage cursor can carry. Tool names are longer than session ids. */
const TOOL_USAGE_CURSOR_CHARS = 512;

/** The four SQL texts. Each runs on both SQLite and PGLite. */
export const BACKEND_DATABASE_SQL: Readonly<Record<BackendDatabaseQueryName, string>> = {
  // $1 workspace, $2 since, $3 kinds, $4 afterId, $5 limit
  messages: `SELECT m.id, m.session_id, m.created_at, m.message_kind, m.hidden,
       substr(m.content, 1, 16384) AS content, length(m.content) AS content_length
FROM ai_agent_messages m JOIN ai_sessions s ON s.id = m.session_id
WHERE s.workspace_id = $1 AND m.created_at >= $2 AND m.message_kind = ANY($3) AND m.id > $4
ORDER BY m.id ASC LIMIT $5`,
  // $1 workspace, $2 updatedSince, $3 afterId, $4 limit
  sessions: `SELECT id, provider, model, title, session_type, agent_role, created_by_session_id, parent_session_id,
       worktree_id, status, mode, is_archived, metadata, created_at, updated_at
FROM ai_sessions
WHERE workspace_id = $1 AND updated_at >= $2 AND id > $3
ORDER BY id ASC LIMIT $4`,
  // $1 workspace, $2 day, $3 afterTool, $4 afterProvider, $5 limit
  // The first page sends null for $3 and $4. Then the comparison is NULL and COALESCE turns it
  // into TRUE, so every row passes, including a row whose names are empty strings. An empty
  // string is a real cursor value, not "no cursor". (A plain `$3 IS NULL` fails on PGLite,
  // which cannot infer the parameter type without a cast.)
  toolUsage: `SELECT tool_name, mcp_server, mcp_tool, provider, day, count, error_count
FROM tool_usage_counters
WHERE project_path = $1 AND day = $2
  AND COALESCE(tool_name > $3 OR (tool_name = $3 AND provider > $4), TRUE)
ORDER BY tool_name ASC, provider ASC LIMIT $5`,
  // $1 workspace, $2 since, $3 afterId, $4 limit
  fileEdits: `SELECT e.id, e.session_id, e.message_id, e.tool_use_id, e.created_at, f.file_path, f.link_type
FROM ai_tool_call_file_edits e
JOIN ai_sessions s ON s.id = e.session_id
JOIN session_files f ON f.id = e.session_file_id
WHERE s.workspace_id = $1 AND e.created_at >= $2 AND e.id > $3
ORDER BY e.id ASC LIMIT $4`,
};

/** Every error from this file. The message always starts with `databaseQuery: `. */
export class BackendDatabaseQueryError extends Error {
  constructor(message: string) {
    super(`databaseQuery: ${message}`);
    this.name = 'BackendDatabaseQueryError';
  }
}

/** A query ready to run: the SQL text, its parameters, and the page size. */
export interface BuiltQuery {
  sql: string;
  params: unknown[];
  limit: number;
}

/** The part of the database facade this file needs. */
export interface ReadOnlyDb {
  queryReadOnly<T>(sql: string, params?: unknown[], timeoutMs?: number): Promise<{ rows: T[] }>;
}

// Argument schemas. Each one is strict, so an unknown key is an error.
const limit = z.number().int().min(1).max(BACKEND_DATABASE_MAX_ROWS).default(BACKEND_DATABASE_MAX_ROWS);
const numericAfterId = z.number().int().min(0).default(0);
const isoDateTime = z.iso.datetime({ offset: true });

/**
 * A toolUsage cursor is the JSON text of `[tool_name, provider]`. The two names
 * are unique once the workspace and the day are fixed (the table key), so they
 * mark one row. The schema reads the text back into the two names.
 */
const toolUsageCursor = z
  .string()
  .max(TOOL_USAGE_CURSOR_CHARS)
  .transform((text, ctx): [string, string] => {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'afterId is not a valid cursor' });
      return z.NEVER;
    }
    const pair = z.tuple([z.string(), z.string()]).safeParse(value);
    if (!pair.success) {
      ctx.addIssue({ code: 'custom', message: 'afterId is not a valid cursor: expected two strings' });
      return z.NEVER;
    }
    return pair.data;
  });

const ARG_SCHEMAS = {
  messages: z
    .object({
      since: isoDateTime,
      afterId: numericAfterId,
      kinds: z.array(z.enum(['user', 'assistant', 'tool', 'system', 'meta'])).min(1).max(5).default(['tool']),
      limit,
    })
    .strict(),
  sessions: z.object({ updatedSince: isoDateTime, afterId: z.string().max(SESSION_CURSOR_CHARS).default(''), limit }).strict(),
  toolUsage: z.object({ day: z.iso.date(), afterId: toolUsageCursor.optional(), limit }).strict(),
  fileEdits: z.object({ since: isoDateTime, afterId: numericAfterId, limit }).strict(),
} as const;

/** The checked arguments of one query: the output type of its schema. */
type ArgsOf<Q extends keyof typeof ARG_SCHEMAS> = z.output<(typeof ARG_SCHEMAS)[Q]>;

/** Say whether a value is one of the four query names. */
function isQueryName(name: unknown): name is BackendDatabaseQueryName {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(ARG_SCHEMAS, name);
}

/** Turn a stored time (text or Date) into ISO text. */
function asIsoText(v: unknown): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

/**
 * Check the arguments and build the SQL parameters.
 * `$1` is always the workspace path from the host, never a value from `args`.
 * A blank workspace path is refused before any SQL runs: `tool_usage_counters.project_path`
 * is an empty string for rows with no workspace, so a blank path would match them.
 */
export function buildBackendDatabaseQuery(name: unknown, args: unknown, workspacePath: string): BuiltQuery {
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
  const sql = BACKEND_DATABASE_SQL[name];
  switch (name) {
    case 'messages': {
      const a = parsed.data as ArgsOf<'messages'>;
      return { sql, params: [workspacePath, new Date(a.since).toISOString(), a.kinds, a.afterId, a.limit], limit: a.limit };
    }
    case 'sessions': {
      const a = parsed.data as ArgsOf<'sessions'>;
      return { sql, params: [workspacePath, new Date(a.updatedSince).toISOString(), a.afterId, a.limit], limit: a.limit };
    }
    case 'toolUsage': {
      const a = parsed.data as ArgsOf<'toolUsage'>;
      const [afterTool, afterProvider] = a.afterId ?? [null, null];
      return { sql, params: [workspacePath, a.day, afterTool, afterProvider, a.limit], limit: a.limit };
    }
    case 'fileEdits': {
      const a = parsed.data as ArgsOf<'fileEdits'>;
      return { sql, params: [workspacePath, new Date(a.since).toISOString(), a.afterId, a.limit], limit: a.limit };
    }
  }
}

/**
 * Read the metadata column: an object as is, text through JSON.parse, anything else `{}`.
 * Metadata whose JSON text is longer than `BACKEND_DATABASE_METADATA_CHARS` also becomes `{}`.
 */
function parseMetadata(v: unknown): Record<string, unknown> {
  let value = v;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  if (JSON.stringify(value).length > BACKEND_DATABASE_METADATA_CHARS) return {};
  return value as Record<string, unknown>;
}

/** Return the value as text, or null when it is missing. */
function textOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

/** Map one raw database row (snake case) to the public row type (camel case). */
export function mapBackendDatabaseRow<Q extends BackendDatabaseQueryName>(
  name: Q,
  raw: Record<string, unknown>,
): BackendDatabaseRows[Q] {
  let row: BackendDatabaseRows[BackendDatabaseQueryName];
  switch (name) {
    case 'messages':
      row = {
        id: Number(raw.id),
        sessionId: String(raw.session_id),
        createdAt: asIsoText(raw.created_at),
        messageKind: textOrNull(raw.message_kind) as BackendDatabaseRows['messages']['messageKind'],
        hidden: Boolean(raw.hidden),
        content: String(raw.content ?? ''),
        contentLength: Number(raw.content_length),
      };
      break;
    case 'sessions':
      row = {
        id: String(raw.id),
        provider: String(raw.provider),
        model: textOrNull(raw.model),
        title: String(raw.title ?? '').slice(0, BACKEND_DATABASE_TITLE_CHARS),
        sessionType: textOrNull(raw.session_type),
        agentRole: textOrNull(raw.agent_role),
        createdBySessionId: textOrNull(raw.created_by_session_id),
        parentSessionId: textOrNull(raw.parent_session_id),
        worktreeId: textOrNull(raw.worktree_id),
        status: textOrNull(raw.status),
        mode: textOrNull(raw.mode),
        isArchived: Boolean(raw.is_archived),
        metadata: parseMetadata(raw.metadata),
        createdAt: asIsoText(raw.created_at),
        updatedAt: asIsoText(raw.updated_at),
      };
      break;
    case 'toolUsage':
      row = {
        toolName: String(raw.tool_name),
        mcpServer: textOrNull(raw.mcp_server),
        mcpTool: textOrNull(raw.mcp_tool),
        provider: String(raw.provider),
        day: String(raw.day),
        count: Number(raw.count),
        errorCount: Number(raw.error_count),
      };
      break;
    case 'fileEdits':
      row = {
        id: Number(raw.id),
        sessionId: String(raw.session_id),
        messageId: Number(raw.message_id),
        toolUseId: textOrNull(raw.tool_use_id),
        createdAt: asIsoText(raw.created_at),
        filePath: String(raw.file_path),
        linkType: raw.link_type as BackendDatabaseRows['fileEdits']['linkType'],
      };
      break;
    default:
      throw new BackendDatabaseQueryError(`unknown query ${JSON.stringify(String(name))}`);
  }
  return row as BackendDatabaseRows[Q];
}

/**
 * Run one named query through the read-only database facade.
 * Every failure, including a database error, is a `BackendDatabaseQueryError`.
 *
 * A caller that knows the query name gets the row type of that query. The host
 * passes a name it has not checked yet, so the second form returns every row type.
 */
export async function runBackendDatabaseQuery<Q extends BackendDatabaseQueryName>(
  db: ReadOnlyDb,
  name: Q,
  args: unknown,
  workspacePath: string,
): Promise<BackendDatabaseResult<Q>>;
export async function runBackendDatabaseQuery(
  db: ReadOnlyDb,
  name: unknown,
  args: unknown,
  workspacePath: string,
): Promise<BackendDatabaseResult<BackendDatabaseQueryName>>;
export async function runBackendDatabaseQuery(
  db: ReadOnlyDb,
  name: unknown,
  args: unknown,
  workspacePath: string,
): Promise<BackendDatabaseResult<BackendDatabaseQueryName>> {
  const built = buildBackendDatabaseQuery(name, args, workspacePath);
  const queryName = name as BackendDatabaseQueryName;
  let raw: { rows: Record<string, unknown>[] };
  try {
    raw = await db.queryReadOnly<Record<string, unknown>>(built.sql, built.params, BACKEND_DATABASE_TIMEOUT_MS);
  } catch (err) {
    // The caller gets a fixed text. The database detail (table and column names) stays in the log.
    logger.main.error(`[backendDatabaseQueries] ${queryName} failed:`, err);
    throw new BackendDatabaseQueryError(`${queryName} failed`);
  }
  const rows = raw.rows.map((r) => mapBackendDatabaseRow(queryName, r));
  const more = rows.length === built.limit;
  let nextAfterId: number | string | null = null;
  if (more) {
    const last = rows[rows.length - 1];
    if (queryName === 'toolUsage') {
      const usage = last as BackendDatabaseRows['toolUsage'];
      nextAfterId = JSON.stringify([usage.toolName, usage.provider]);
    } else {
      nextAfterId = (last as { id: number | string }).id;
    }
  }
  return { rows, more, nextAfterId };
}
