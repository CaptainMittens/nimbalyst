import { database } from '../../database/PGLiteDatabaseWorker';
import { sameWorkspaceIdentity } from '../../utils/workspaceIdentity';
import type { ProjectRunSheets, RunSheetResolveResult } from '../../../shared/runSheet';
import { readProjectRunSheets, readRunSheetHead, readWorkflowDrafts, resolveRunSheetForSession, type BoardSheetSession, type RunSheetSessionRow } from './runSheetDiscovery';

export async function listProjectRunSheets(workspacePath: string, sessions: BoardSheetSession[]): Promise<ProjectRunSheets> {
  const worktrees = new Map<string, string>();
  if (sessions.some(s => s.worktreeId && !s.remoteHostDeviceId && !s.isArchived)) {
    const { rows } = await database.query<{ id: string; path: string }>(
      `SELECT DISTINCT w.id, w.path FROM ai_sessions s
       JOIN worktrees w ON s.worktree_id = w.id WHERE s.workspace_id = $1`, [workspacePath]);
    for (const row of rows) worktrees.set(row.id, row.path);
  }
  const [result, saved] = await Promise.all([
    readProjectRunSheets(workspacePath, sessions, worktrees),
    readWorkflowDrafts(workspacePath),
  ]);
  return { sheets: result.sheets, drafts: saved.drafts, incomplete: result.incomplete || saved.incomplete };
}

export async function getRunSheetSession(sessionId: string, workspacePath: string): Promise<RunSheetSessionRow | null> {
  const { rows } = await database.query<any>(
    `SELECT s.id, s.title, s.provider, s.session_type, s.workspace_id, s.created_by_session_id, s.is_archived, s.worktree_id, w.is_archived AS worktree_archived,
            s.metadata->>'originalSpawnerSessionId' AS original_spawner_session_id,
            s.metadata->'workflowMembership'->>'coordinatorSessionId' AS workflow_coordinator_id,
            s.metadata->>'remoteHostDeviceId' AS remote_host_device_id,
            w.path AS worktree_path
       FROM ai_sessions s
       LEFT JOIN worktrees w ON s.worktree_id = w.id
      WHERE s.id = $1
      LIMIT 1`,
    [sessionId],
  );
  const row = rows[0];
  if (!row || row.remote_host_device_id || !sameWorkspaceIdentity(row.workspace_id, workspacePath)) return null;
  return {
    id: row.id,
    title: row.title || 'Untitled Session',
    provider: row.provider,
    worktreeId: row.worktree_id ?? null,
    sessionType: row.session_type,
    isArchived: !!(row.is_archived || row.worktree_archived || (row.worktree_id && !row.worktree_path)),
    workspacePath: row.workspace_id,
    createdBySessionId: row.created_by_session_id ?? null,
    originalSpawnerSessionId: row.original_spawner_session_id ?? null,
    workflowCoordinatorSessionId: row.workflow_coordinator_id ?? null,
    worktreePath: row.worktree_path ?? null,
  };
}

export async function resolveRunSheet(sessionId: string, workspacePath: string): Promise<RunSheetResolveResult> {
  const candidatePaths: string[] = [];
  const match = await resolveRunSheetForSession(sessionId, workspacePath, {
    getSession: getRunSheetSession,
    readHead: (filePath) => {
      candidatePaths.push(filePath);
      return readRunSheetHead(filePath);
    },
  });
  return { candidatePaths, ...(match ?? { filePath: null }) };
}
