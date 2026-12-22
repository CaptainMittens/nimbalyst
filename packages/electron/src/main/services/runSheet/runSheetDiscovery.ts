/**
 * Finding the run sheet that covers a session: walk the spawn edge upward,
 * starting with the session itself, until a session has a file at
 * `nimbalyst-local/orchestration/<its id>.md` under its worktree (when it has
 * one) or the workspace, whose frontmatter has `runSheet:`. A same-named file
 * without it (an older ledger) is not a run sheet, and the walk goes on.
 *
 * The spawn edge is `created_by_session_id`. A user move to another manager
 * nulls it and keeps the first spawner in `metadata.originalSpawnerSessionId`,
 * so the walk follows that when the column is empty: the coordinator that
 * spawned the session still keeps the sheet that names it.
 *
 * Pure over injected lookups so the walk is testable without a database.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { hasRunSheetFrontmatter, RUN_SHEET_DIR, type RunSheetResolution } from '../../../shared/runSheet';
import { isCheckLogPath, WORKFLOW_DRAFT_DIR, type CheckLog, type ProjectRunSheets, type WorkflowDraftFile } from '../../../shared/runSheet';
import { constants } from 'node:fs';
import { isPathInWorkspace } from '../../../shared/pathUtils';

// Resolve relative paths against the checkout that owns the sheet. A log is
// untrusted text, never a command, a URL to fetch or a path to open externally.
export async function readCheckLog(sheet: string, log: string): Promise<CheckLog | null> {
  if (!isCheckLogPath(log)) return null;
  try {
    const root = path.resolve(path.dirname(sheet), '../..');
    const file = path.resolve(root, log);
    if (!isPathInWorkspace(file, root)) return null;
    const actualRoot = await fs.realpath(root);
    const actual = await fs.realpath(file);
    if (actual !== path.resolve(actualRoot, path.relative(root, file))) return null;
    if (!(await fs.stat(actual)).isFile()) return null;
    const handle = await fs.open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return null;
      const limit = 256 * 1024;
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(limit + 1), 0, limit + 1, 0);
      const data = buffer.subarray(0, Math.min(bytesRead, limit));
      if (data.includes(0)) return null;
      return { text: data.toString('utf8'), truncated: bytesRead > limit };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export interface BoardSheetSession {
  id: string;
  isArchived?: boolean;
  remoteHostDeviceId?: string;
  worktreeId?: string | null;
}

/** Look in each orchestration directory once, even with thousands of sessions.
 * Only exact filenames for the workspace's visible local sessions are eligible. */
export async function readProjectRunSheets(
  workspacePath: string, sessions: BoardSheetSession[], worktrees: Map<string, string>,
): Promise<ProjectRunSheets> {
  const result: ProjectRunSheets = { sheets: [], incomplete: false };
  const roots = new Map<string, Map<string, string>>();
  for (const session of sessions) {
    if (session.isArchived || session.remoteHostDeviceId) continue;
    const root = session.worktreeId ? worktrees.get(session.worktreeId) : workspacePath;
    if (!root) continue;
    const files = roots.get(root) ?? new Map<string, string>();
    files.set(session.id + '.md', session.id);
    roots.set(root, files);
  }
  // Bound background reads. Oversize sheets can still be opened individually.
  let remaining = 8 * 1024 * 1024;
  for (const [root, files] of roots) {
    const directory = path.join(root, RUN_SHEET_DIR);
    try {
      const actual = await fs.realpath(directory);
      if (actual !== path.join(await fs.realpath(root), RUN_SHEET_DIR)) {
        result.incomplete = true;
        continue;
      }
      for (const entry of await fs.readdir(actual, { withFileTypes: true })) {
        const coordinatorSessionId = files.get(entry.name);
        if (!entry.isFile() || !coordinatorSessionId) continue;
        try {
          const file = path.join(actual, entry.name);
          const { size } = await fs.stat(file);
          if (size > Math.min(remaining, 1024 * 1024)) {
            result.incomplete = true;
            continue;
          }
          remaining -= size;
          const markdown = await fs.readFile(file, 'utf8');
          if (hasRunSheetFrontmatter(markdown)) result.sheets.push({ coordinatorSessionId, markdown });
        } catch {
          result.incomplete = true;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.incomplete = true;
    }
  }
  return result;
}

/** Saved workflows that no chat has started. Same directory and size limits as sheets. */
export async function readWorkflowDrafts(
  workspacePath: string,
): Promise<{ drafts: WorkflowDraftFile[]; incomplete: boolean }> {
  const drafts: WorkflowDraftFile[] = [];
  let incomplete = false;
  try {
    const actual = await fs.realpath(path.join(workspacePath, WORKFLOW_DRAFT_DIR));
    if (actual !== path.join(await fs.realpath(workspacePath), WORKFLOW_DRAFT_DIR)) return { drafts, incomplete: true };
    let remaining = 8 * 1024 * 1024;
    for (const entry of await fs.readdir(actual, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.md')) continue;
      try {
        const file = path.join(actual, entry.name);
        const { size } = await fs.stat(file);
        if (size > Math.min(remaining, 1024 * 1024)) {
          incomplete = true;
          continue;
        }
        remaining -= size;
        const markdown = await fs.readFile(file, 'utf8');
        if (hasRunSheetFrontmatter(markdown)) drafts.push({ file: entry.name, markdown });
      } catch {
        incomplete = true;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true;
  }
  return { drafts, incomplete };
}

/** The `ai_sessions` facts the run sheet services read. */
export interface RunSheetSessionRow {
  title?: string;
  provider?: string;
  worktreeId?: string | null;
  sessionType?: string;
  isArchived?: boolean;
  id: string;
  /** The workspace the session is stored under. */
  workspacePath: string;
  createdBySessionId: string | null;
  originalSpawnerSessionId: string | null;
  workflowCoordinatorSessionId?: string | null;
  worktreePath: string | null;
}

export interface RunSheetDiscoveryDeps {
  /** The session when it exists in `workspacePath`, else null. */
  getSession(sessionId: string, workspacePath: string): Promise<RunSheetSessionRow | null>;
  /** The first few KB of the file, or null when it does not exist or cannot be read. */
  readHead(filePath: string): Promise<string | null>;
}

const HEAD_CHUNK_BYTES = 4096;
/**
 * Generous, but a cap: a frontmatter whose closing delimiter lies past it,
 * or that never closes, reads as not a run sheet.
 */
export const HEAD_CAP_BYTES = 256 * 1024;
const FRONTMATTER_CLOSE = /\r?\n---[ \t]*(\r?\n|$)/;

/**
 * The start of a file, read in chunks until its leading frontmatter closes
 * (V22: no fixed prefix length). Stops after the first chunk when the file
 * does not open with `---`, and at `capBytes` otherwise: a frontmatter whose
 * closing delimiter is past the cap (or that never closes) reads as not a run
 * sheet, because `hasRunSheetFrontmatter` needs the delimiter. Null
 * when the file is missing or not a regular file.
 */
export async function readRunSheetHead(filePath: string, options: { capBytes?: number } = {}): Promise<string | null> {
  const cap = options.capBytes ?? HEAD_CAP_BYTES;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    if (!(await handle.stat()).isFile()) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < cap) {
      const buffer = Buffer.alloc(Math.min(HEAD_CHUNK_BYTES, cap - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
      const head = Buffer.concat(chunks).toString('utf-8');
      if (!/^\uFEFF?---[ \t]*\r?\n/.test(head) && head.length >= 4) break;
      // Search after the opening line, so the opener itself is not the close.
      const afterOpen = head.indexOf('\n');
      if (afterOpen >= 0 && FRONTMATTER_CLOSE.test(head.slice(afterOpen))) break;
    }
    return Buffer.concat(chunks).toString('utf-8');
  } catch (error) {
    // Missing candidates allow discovery to continue up the session chain.
    // A failed read must leave the current selection available for retry.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** A runaway bound, matching the hierarchy's own depth cap. */
const MAX_WALK = 256;

/** Where `session` keeps its run sheet, whether or not one exists. */
export function runSheetPathFor(session: Pick<RunSheetSessionRow, 'id' | 'worktreePath'>, workspacePath: string): string {
  return path.join(session.worktreePath || workspacePath, RUN_SHEET_DIR, `${session.id}.md`);
}

export function parentSessionId(row: RunSheetSessionRow): string | null {
  return row.createdBySessionId || row.originalSpawnerSessionId || null;
}

export async function resolveRunSheetForSession(
  sessionId: string,
  workspacePath: string,
  deps: RunSheetDiscoveryDeps,
): Promise<RunSheetResolution | null> {
  if (!sessionId) throw new Error('sessionId is required');
  if (!workspacePath) throw new Error('workspacePath is required');

  const seen = new Set<string>();
  let currentId: string | null = sessionId;
  while (currentId && !seen.has(currentId) && seen.size < MAX_WALK) {
    seen.add(currentId);
    const session = await deps.getSession(currentId, workspacePath);
    if (!session) return null;
    // Explicit membership belongs only to the session that joined. Do not
    // follow the coordinator's own memberships or change its descendants.
    const joined = session.workflowCoordinatorSessionId;
    if (currentId === sessionId && joined && joined !== sessionId) {
      const owner = await deps.getSession(joined, workspacePath);
      if (owner && !owner.isArchived && owner.sessionType !== 'workstream') {
        const filePath = runSheetPathFor(owner, workspacePath);
        const head = await deps.readHead(filePath);
        if (head !== null && hasRunSheetFrontmatter(head)) {
          return { coordinatorSessionId: owner.id, filePath };
        }
      }
    }
    const filePath = runSheetPathFor(session, workspacePath);
    const head = await deps.readHead(filePath);
    if (head !== null && hasRunSheetFrontmatter(head)) {
      return { coordinatorSessionId: session.id, filePath };
    }
    currentId = parentSessionId(session);
  }
  return null;
}
