export const RUN_SHEET_FEATURE_EXTENSION_ID = 'com.nimbalyst.planning';

/** Folder, relative to a workspace or worktree root, that holds run sheets. */
export const RUN_SHEET_DIR = 'nimbalyst-local/orchestration';

/** Folder, relative to the workspace root, that holds saved workflows no chat has started. */
export const WORKFLOW_DRAFT_DIR = 'nimbalyst-local/plans/workflows';

/** A saved workflow file. `markdown` is the version the window last read. */
export interface WorkflowDraftFile {
  /** File name inside WORKFLOW_DRAFT_DIR. */
  file: string;
  markdown: string;
}

export interface CreateWorkflowRequest {
  workspacePath: string;
  coordinatorSessionId: string;
  title: string;
  layout: import('./visualWorkflow').WorkflowLayout;
  tasks: Array<
    { id: string; title: string; sessionId: string } & Partial<
      Pick<SaveWorkflowDraftRequest['tasks'][number], 'mode' | 'note' | 'automatic'>
    >
  >;
  /** Start from this saved workflow and keep its notes and checklists. */
  draft?: WorkflowDraftFile;
  /** Text to start from when the workflow moved here from another project. */
  template?: string;
}

export interface SaveWorkflowDraftRequest {
  workspacePath: string;
  title: string;
  layout: import('./visualWorkflow').WorkflowLayout;
  tasks: Array<{
    id: string;
    title: string;
    /** Empty when nobody is assigned yet. */
    sessionId: string;
    mode: 'continue' | 'review';
    note: string;
    automatic: boolean;
  }>;
  /** The file to update. A new file is created without it. */
  draft?: WorkflowDraftFile;
  /** Text a new file starts from, such as a workflow from another project. */
  template?: string;
}
export type SaveWorkflowDraftResult = { success: true; draft: WorkflowDraftFile } | { success: false; message: string };

export interface StartWorkflowDraftRequest {
  workspacePath: string;
  sessionId: string;
  file: string;
}

export interface RunSheetResolution {
  coordinatorSessionId: string;
  /** Absolute path of the sheet file. */
  filePath: string;
}

/** Included only when the Command Center requests planning data. */
export interface ProjectRunSheets {
  sheets: Array<{ coordinatorSessionId: string; markdown: string }>;
  incomplete: boolean;
  drafts?: WorkflowDraftFile[];
}

/** Files examined in order, including missing sheets that would take precedence. */
export type RunSheetResolveResult = { candidatePaths: string[] } & (RunSheetResolution | { filePath: null });

export interface RunSheetResolveRequest {
  workspacePath: string;
  sessionId: string;
}

export interface WorkflowMembership {
  coordinatorSessionId: string;
  /** Last known sheet title for the closed picker. */
  title: string;
}

export const RUN_SHEET_CHANNELS = {
  setMembership: 'run-sheet:set-membership',
  createWorkflow: 'run-sheet:create-workflow',
  saveDraft: 'run-sheet:save-draft',
  startDraft: 'run-sheet:start-draft',
  assignStep: 'run-sheet:assign-step',
  moveStep: 'run-sheet:move-step',
  checkLog: 'run-sheet:check-log',
  /** invoke: (RunSheetResolveRequest) => RunSheetResolveResult */
  resolve: 'run-sheet:resolve',
} as const;

export interface CheckLog {
  text: string;
  truncated: boolean;
}

export interface MoveStepRequest {
  workspacePath: string;
  coordinatorSessionId: string;
  stepId: string;
  stage: string | null;
  expected: string;
}

export interface AssignStepRequest extends Omit<MoveStepRequest, 'stage'> {
  /** Primary session first, then the other local sessions sharing the same task. */
  sessionIds: string[];
}

export type MoveStepResult = { success: true } | { success: false; message: string };

export function isCheckLogPath(value: string): boolean {
  return !/[\r\n\0]/.test(value) && !value.includes('://') && /\.(log|txt|out)$/i.test(value);
}

/**
 * The coordinator session id a sheet path names, or null when the path is not
 * `.../nimbalyst-local/orchestration/<id>.md`. String-only so the renderer can
 * use it without importing Node path helpers.
 */
export function runSheetCoordinatorIdFromPath(filePath: string | null | undefined): string | null {
  if (!filePath) return null;
  const match = /[\\/]nimbalyst-local[\\/]orchestration[\\/]([^\\/]+)\.md$/.exec(filePath);
  return match ? match[1] : null;
}

/** True when `head` starts with frontmatter that has a top-level `runSheet` key. */
export function hasRunSheetFrontmatter(head: string): boolean {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(head);
  return !!match && /^runSheet[ \t]*:/m.test(match[1]);
}

// Recognize the same documents in Files and Progress, including on startup
// before session metadata and extensions have loaded.
export function isRunSheetDocument(filePath: string, content: string | ArrayBuffer): boolean {
  return runSheetCoordinatorIdFromPath(filePath) !== null
    && typeof content === 'string' && hasRunSheetFrontmatter(content);
}
