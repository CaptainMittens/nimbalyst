/**
 * Backend-module database API: `ctx.services.database`.
 *
 * A module can read a small, fixed set of Nimbalyst data: chat messages,
 * sessions, tool usage counts and file edits. It cannot send its own SQL.
 * It picks one of four named queries and gives the arguments. The host runs
 * the query, and it only returns rows of the workspace the module is bound to.
 *
 * Each call returns at most 500 rows and has a 5 second limit. On SQLite the
 * limit does not cancel a query that is already running, so a slow query can
 * run longer than 5 seconds. Long message text is cut to 16384 characters;
 * `contentLength` holds the full length. A session `title` is cut to 500
 * characters. The `metadata` of a session is `{}` when its JSON text is longer
 * than 4096 characters. To read more rows, call again with `afterId` set to
 * `nextAfterId`.
 *
 * A module runs only one `database.query` at a time. A second call while
 * another one runs gets a busy error. Wait and try again later.
 *
 * The host always binds a real workspace path. A call with an empty workspace
 * is refused.
 *
 * Requires the `nimbalyst-workspace-history-read` permission in the module's
 * `permissions`.
 */

/** The four queries a module can run. */
export type BackendDatabaseQueryName = 'messages' | 'sessions' | 'toolUsage' | 'fileEdits';

/** Kinds of chat message. */
export type BackendMessageKind = 'user' | 'assistant' | 'tool' | 'system' | 'meta';

/**
 * Arguments for each query. An unknown key is refused. The `afterId` of
 * `sessions` is a string of at most 64 characters. The `afterId` of `toolUsage`
 * is an opaque string: pass back the `nextAfterId` you got, and do not build one.
 */
export interface BackendDatabaseQueryArgs {
  messages: { since: string; afterId?: number; kinds?: BackendMessageKind[]; limit?: number };
  sessions: { updatedSince: string; afterId?: string; limit?: number };
  toolUsage: { day: string; afterId?: string; limit?: number };
  fileEdits: { since: string; afterId?: number; limit?: number };
}

export interface BackendMessageRow {
  id: number;
  sessionId: string;
  createdAt: string;
  messageKind: BackendMessageKind | null;
  hidden: boolean;
  /** At most 16384 characters. */
  content: string;
  /** Full length of the stored text, before the cut. */
  contentLength: number;
}

export interface BackendSessionRow {
  id: string;
  provider: string;
  model: string | null;
  /** At most 500 characters. A longer title is cut. */
  title: string;
  sessionType: string | null;
  agentRole: string | null;
  createdBySessionId: string | null;
  parentSessionId: string | null;
  worktreeId: string | null;
  status: string | null;
  mode: string | null;
  isArchived: boolean;
  /** `{}` when the stored JSON text is longer than 4096 characters. */
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface BackendToolUsageRow {
  toolName: string;
  mcpServer: string | null;
  mcpTool: string | null;
  provider: string;
  day: string;
  count: number;
  errorCount: number;
}

export interface BackendFileEditRow {
  id: number;
  sessionId: string;
  messageId: number;
  toolUseId: string | null;
  createdAt: string;
  filePath: string;
  linkType: 'edited' | 'referenced' | 'read';
}

/** The row type of each query. */
export interface BackendDatabaseRows {
  messages: BackendMessageRow;
  sessions: BackendSessionRow;
  toolUsage: BackendToolUsageRow;
  fileEdits: BackendFileEditRow;
}

export interface BackendDatabaseResult<Q extends BackendDatabaseQueryName> {
  rows: BackendDatabaseRows[Q][];
  /**
   * True when the page is full, so more rows may follow. It is also true when
   * exactly `limit` rows remain, so the next call can return no rows.
   */
  more: boolean;
  /**
   * Pass this as `afterId` to get the next page. `null` when `more` is false.
   * It is a number for `messages` and `fileEdits`, and a string for `sessions`
   * and `toolUsage`. The `toolUsage` string is opaque: pass back what you got.
   */
  nextAfterId: number | string | null;
}

/**
 * `ctx.services.database`. Requires `nimbalyst-workspace-history-read`.
 * Absent on a host without this change, so a module checks
 * `typeof services.database?.query === 'function'`.
 */
export interface BackendDatabaseService {
  query<Q extends BackendDatabaseQueryName>(
    name: Q,
    args: BackendDatabaseQueryArgs[Q],
  ): Promise<BackendDatabaseResult<Q>>;
}
