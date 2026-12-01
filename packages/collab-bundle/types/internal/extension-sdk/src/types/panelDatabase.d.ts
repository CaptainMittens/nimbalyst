/**
 * Fixed, named database reads for panels (`host.data.read`).
 *
 * A panel names one query and passes small arguments. It never sends SQL and
 * never sends a workspace: the host binds every query to the workspace of the
 * window that asked. Requires the `nimbalyst-workspace-history-read`
 * permission in the extension manifest.
 *
 * Rows come back raw, in the column names of the table (snake case), so a
 * panel that used to run the same SQL through `host.data.query` can keep its
 * own row mapping.
 */
/** Names of the queries a panel can run. */
export type PanelDatabaseQueryName = 'sessions' | 'sessionById' | 'sessionCount' | 'editedFiles' | 'sessionMessages' | 'trackerItems' | 'trackerItemById' | 'trackerItemCount' | 'trackerBody' | 'trackerTypeDefs';
/**
 * Most rows a newest-first read returns: `sessions` with `order: 'newest'`,
 * `trackerItems` with `order: 'updated'`, and `editedFiles` with `newestSessions`.
 */
export declare const PANEL_DATABASE_MAX_NEWEST_ROWS = 1000;
/** Most rows one id-cursor page returns: `sessions` and `trackerItems` with `order: 'id'`, and `editedFiles` pages. */
export declare const PANEL_DATABASE_MAX_PAGE_ROWS = 5000;
/** Most rows a `sessionMessages` call returns. */
export declare const PANEL_DATABASE_MAX_MESSAGE_ROWS = 5000;
/** Arguments for each query. */
export interface PanelDatabaseArgs {
    /**
     * Sessions of this workspace.
     * `order: 'newest'` sorts by creation time, newest first, and needs `since`
     * (ISO time; only sessions created after it).
     * `order: 'id'` pages by id: it returns sessions with an id above `afterId`.
     * Archived sessions are left out unless `includeArchived` is true.
     */
    sessions: {
        order: 'newest' | 'id';
        since?: string;
        afterId?: string;
        includeArchived?: boolean;
        limit?: number;
    };
    /** One session of this workspace by id (zero or one row). */
    sessionById: {
        id: string;
    };
    /** Count of sessions of this workspace, as one row `{ n }`. */
    sessionCount: {
        includeArchived?: boolean;
    };
    /**
     * Files that sessions of this workspace edited.
     * Form one: the files of the N newest sessions created after `since`.
     * Form two: a page ordered by session id, then path, after the cursor.
     */
    editedFiles: {
        newestSessions: {
            since: string;
            limit: number;
        };
    } | {
        afterSessionId?: string;
        afterPath?: string;
        limit?: number;
    };
    /**
     * Chat messages of one session of this workspace, oldest first.
     * A session of another workspace gives no rows.
     */
    sessionMessages: {
        sessionId: string;
        kinds: Array<'assistant' | 'tool'>;
        limit?: number;
    };
    /**
     * Tracker items of this workspace (not deleted).
     * `order: 'updated'` sorts by last update, newest first.
     * `order: 'id'` pages by id: it returns items with an id above `afterId`.
     */
    trackerItems: {
        order: 'updated' | 'id';
        afterId?: string;
        includeArchived?: boolean;
        limit?: number;
    };
    /** One tracker item of this workspace by id (zero or one row). */
    trackerItemById: {
        id: string;
    };
    /** Count of tracker items of this workspace, as one row `{ n }`. */
    trackerItemCount: {
        includeArchived?: boolean;
    };
    /** The newest body text of one tracker item of this workspace (zero or one row). */
    trackerBody: {
        itemId: string;
    };
    /** Tracker type definitions of this workspace. */
    trackerTypeDefs: Record<string, never>;
}
/** One session row. */
export interface PanelSessionRow {
    id: string;
    title: string | null;
    provider: string;
    model: string | null;
    status: string | null;
    session_type: string | null;
    agent_role: string | null;
    worktree_id: string | null;
    created_at: string | Date;
    updated_at: string | Date;
    last_activity: string | Date | null;
    /** An object on PGLite, JSON text on SQLite: parse it defensively. */
    metadata: Record<string, unknown> | string | null;
    /** A boolean on PGLite, 0 or 1 on SQLite. */
    is_archived: boolean | number | null;
}
/** One tracker item row. */
export interface PanelTrackerItemRow {
    id: string;
    issue_number: number | null;
    issue_key: string | null;
    type: string;
    /** An object on PGLite, JSON text on SQLite: parse it defensively. */
    data: Record<string, unknown> | string | null;
    document_path: string | null;
    title: string | null;
    status: string | null;
    created: string | Date | null;
    updated: string | Date | null;
    /** A boolean on PGLite, 0 or 1 on SQLite. */
    archived: boolean | number | null;
}
/** Row type for each query. */
export interface PanelDatabaseRows {
    sessions: PanelSessionRow;
    sessionById: PanelSessionRow;
    /** `n` is a number on SQLite and may be text on PGLite. */
    sessionCount: {
        n: number | string | null;
    };
    editedFiles: {
        session_id: string;
        file_path: string | null;
    };
    sessionMessages: {
        id: number;
        session_id: string;
        created_at: string | Date;
        content: string | null;
        hidden: boolean | number | null;
    };
    trackerItems: PanelTrackerItemRow;
    trackerItemById: PanelTrackerItemRow;
    trackerItemCount: {
        n: number | string | null;
    };
    trackerBody: {
        content: string | null;
        body_version: number | null;
    };
    trackerTypeDefs: {
        type: string;
        /** An object on PGLite, JSON text on SQLite: parse it defensively. */
        model: Record<string, unknown> | string | null;
        deleted_at: string | Date | null;
    };
}
