import { safeHandle } from '../utils/ipcRegistry';
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { layoutToStore, WORKFLOW_TASK_ID, workflowLayout, workflowNodes } from '../../shared/visualWorkflow';
import {
  RUN_SHEET_CHANNELS,
  RUN_SHEET_DIR,
  WORKFLOW_DRAFT_DIR,
  type RunSheetResolveRequest,
  type MoveStepRequest,
  type AssignStepRequest,
  type MoveStepResult,
  type SaveWorkflowDraftResult,
  type WorkflowMembership,
} from '../../shared/runSheet';
import type { IpcMainInvokeEvent } from 'electron';
import { getRunSheetSession, resolveRunSheet } from '../services/runSheet/runSheetService';
import { projectFiles, broadcastProjectFileWrite } from '../services/projectFileAccess';
import { sha256 } from '../services/ProjectFileService';
import { HANDOFF_LIMIT } from '../../shared/commandCenterHandoff';
import { slugify } from '../services/ActionPromptParser';
import { z } from 'zod';
import { listWindowsWithProject, resolveSenderRequestedWorkspace } from '../window/windowState';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import {
  readCheckLog,
  readProjectRunSheets,
  readWorkflowDrafts,
  runSheetPathFor,
  type RunSheetSessionRow,
} from '../services/runSheet/runSheetDiscovery';
import {
  parseRunSheet,
  moveRunSheetStep,
  assignRunSheetStep,
  writeRunSheetWorkflow,
} from '@nimbalyst/runtime/core/runSheet';
import * as path from 'node:path';

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`${name} is required`);
  return value;
}

const moveRequest = z.object({
  workspacePath: z.string().min(1),
  coordinatorSessionId: z
    .string()
    .min(1)
    .regex(/^[^/\\\0]+$/),
  stepId: z.string().min(1),
  stage: z.string().min(1).nullable(),
  expected: z
    .string()
    .min(1)
    .max(1024 * 1024),
});

const assignRequest = moveRequest.omit({ stage: true }).extend({
  sessionIds: z.array(moveRequest.shape.coordinatorSessionId).min(1).max(100),
});

async function editStep(
  event: IpcMainInvokeEvent,
  request: MoveStepRequest | AssignStepRequest,
): Promise<MoveStepResult> {
  const unavailable = { success: false as const, message: 'This plan is no longer available. Refresh the board.' };
  const { workspacePath, coordinatorSessionId, stepId, expected } = request;
  const allowed = () => resolveSenderRequestedWorkspace(event, workspacePath) === workspacePath;
  if (!allowed()) return unavailable;
  try {
    // The owning checkout and sheet path come from the host, never the card.
    const owner = await getRunSheetSession(coordinatorSessionId, workspacePath);
    if (
      !owner ||
      owner.id !== coordinatorSessionId ||
      owner.isArchived ||
      owner.sessionType === 'workstream' ||
      !allowed()
    )
      return unavailable;
    const root = owner.worktreePath || workspacePath;
    const file = runSheetPathFor(owner, workspacePath);
    // Apply the same size, directory and symlink restrictions as board discovery.
    const { sheets } = await readProjectRunSheets(root, [{ id: owner.id }], new Map());
    if (sheets[0]?.markdown !== expected) {
      return { success: false, message: 'The plan changed. Refresh and review the task before editing it.' };
    }
    let content: string | null;
    if ('sessionIds' in request) {
      const ids = request.sessionIds;
      if (new Set(ids).size !== ids.length || ids.includes('this')) return unavailable;
      // Recheck against the local project even if a stale picker still offers the session.
      for (const id of ids) {
        const row = id === owner.id ? owner : await getRunSheetSession(id, workspacePath);
        if (!row || row.id !== id || row.isArchived || row.sessionType === 'workstream' || !allowed()) {
          return {
            success: false,
            message: 'An assigned session is unavailable. Refresh and review the assignments.',
          };
        }
      }
      content = assignRunSheetStep(
        expected,
        stepId,
        ids.map((id) => (id === owner.id ? 'this' : id)),
      );
    } else {
      content = moveRunSheetStep(expected, stepId, request.stage);
    }
    if (!content)
      return { success: false, message: 'This task cannot be changed safely. Check the Planning run sheet.' };
    if (!allowed()) return unavailable;
    const receipt = await projectFiles.write(root, {
      actor: 'user',
      label: 'sessionIds' in request ? 'Assign Planning task' : 'Move Planning task',
      changes: [{ path: file, expectedSha256: sha256(expected), content }],
    });
    broadcastProjectFileWrite(workspacePath, receipt);
    return { success: true };
  } catch (error) {
    return {
      success: false,
      message:
        (error as { code?: string })?.code === 'PROJECT_FILE_CONFLICT'
          ? 'The plan changed or has unsaved edits. Save those edits and refresh the board.'
          : 'Could not confirm the edit. Refresh the board and check the run sheet.',
    };
  }
}

const title = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\r\n\0]+$/);
const draftFile = z.object({
  file: z.string().regex(/^[^./\\\0][^/\\\0]*\.md$/),
  markdown: moveRequest.shape.expected,
});
const createRequest = moveRequest.pick({ workspacePath: true, coordinatorSessionId: true }).extend({
  title,
  layout: workflowLayout,
  tasks: z
    .array(
      z.object({
        id: z.string().regex(WORKFLOW_TASK_ID),
        title,
        sessionId: moveRequest.shape.coordinatorSessionId,
        mode: z.enum(['continue', 'review']).default('continue'),
        note: z.string().max(HANDOFF_LIMIT).default(''),
        automatic: z.boolean().default(false),
      }),
    )
    .min(2)
    .max(100),
  draft: draftFile.optional(),
  template: draftFile.shape.markdown.optional(),
});
const saveDraftRequest = createRequest.omit({ coordinatorSessionId: true }).extend({
  tasks: z
    .array(
      createRequest.shape.tasks.element.extend({
        sessionId: z.string().regex(/^[^/\\\0]*$/),
      }),
    )
    .min(2)
    .max(100),
});
const startDraftRequest = moveRequest
  .pick({ workspacePath: true })
  .extend({ sessionId: moveRequest.shape.coordinatorSessionId, file: draftFile.shape.file });

const BLANK_WORKFLOW =
  '---\nrunSheet: {}\n---\n# New workflow\n\n```steps\nstages: [started, done]\nitems:\n  - id: step-1\n```\n';
const DRAFT_CHANGED = 'This workflow changed in its file. Open it again before you save.';
const isConflict = (error: unknown) =>
  ['PROJECT_FILE_CONFLICT', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '');

// The sheet parser drops a closing '#' from a heading and reads 'null' or '~'
// as no title. Say so up front instead of failing the read-back check.
function titleProblem(title: string, tasks: { title: string }[]) {
  if (/(^|\s)#+$/.test(title)) return "The workflow name cannot end with ' #'. Remove the closing '#'.";
  if (tasks.some((t) => t.title === 'null' || t.title === '~'))
    return "A task title cannot be 'null' or '~'. Use a different title.";
  return undefined;
}

// ProjectFileService expects an existing parent. Match sheet discovery's
// no-symlink rule at each level before creating the next directory.
async function ensureFolder(root: string, folder: string, allowed: () => boolean): Promise<boolean> {
  let directory = await realpath(root);
  for (const segment of folder.split('/')) {
    directory = path.join(directory, segment);
    try {
      await mkdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if ((await realpath(directory)) !== directory || !allowed()) return false;
  }
  return true;
}

async function writeNewSheet(
  owner: RunSheetSessionRow,
  workspacePath: string,
  content: string,
  allowed: () => boolean,
): Promise<boolean> {
  const root = owner.worktreePath || workspacePath;
  if (!(await ensureFolder(root, RUN_SHEET_DIR, allowed))) return false;
  const receipt = await projectFiles.write(root, {
    actor: 'user',
    label: 'Create workflow in Planning',
    changes: [{ path: runSheetPathFor(owner, workspacePath), content, expectedSha256: null }],
  });
  broadcastProjectFileWrite(workspacePath, receipt);
  return true;
}

// The renderer supplies task data only. Derive both the file path and the
// prerequisites here so a break-off never becomes a required join by mistake.
async function createWorkflow(event: IpcMainInvokeEvent, raw: unknown): Promise<MoveStepResult> {
  const parsed = createRequest.safeParse(raw);
  const invalid = {
    success: false as const,
    message: 'Check the workflow name, tasks and local session assignments.',
  };
  if (!parsed.success) return invalid;
  const { workspacePath, coordinatorSessionId, title, layout, tasks, draft, template } = parsed.data;
  const named = titleProblem(title, tasks);
  if (named) return { success: false, message: named };
  const allowed = () => resolveSenderRequestedWorkspace(event, workspacePath) === workspacePath;
  const nodes = workflowNodes(layout);
  if (!allowed() || nodes.length !== tasks.length || nodes.some((n, i) => n.id !== tasks[i].id)) return invalid;
  try {
    const owner = await getRunSheetSession(coordinatorSessionId, workspacePath);
    if (!owner || owner.id !== coordinatorSessionId || owner.isArchived || owner.sessionType === 'workstream')
      return invalid;
    const assigned = new Map(tasks.map((t) => [t.id, t.sessionId]));
    if (nodes.some((n, i) => n.parents.length && assigned.get(n.parents[0]) === tasks[i].sessionId))
      return invalid;
    for (const id of new Set(assigned.values())) {
      const row = id === owner.id ? owner : await getRunSheetSession(id, workspacePath);
      if (
        !row ||
        id === 'this' ||
        row.id !== id ||
        row.isArchived ||
        row.sessionType === 'workstream' ||
        !allowed()
      )
        return invalid;
    }
    let base = template ?? BLANK_WORKFLOW;
    if (draft) {
      const current = (await readWorkflowDrafts(workspacePath)).drafts.find((d) => d.file === draft.file);
      if (current?.markdown !== draft.markdown) return { success: false, message: DRAFT_CHANGED };
      base = current.markdown;
    }
    const content = writeRunSheetWorkflow(base, {
      title,
      items: tasks.map(({ sessionId, ...task }, i) => ({
        ...task,
        owner: sessionId === owner.id ? 'this' : sessionId,
        dependsOn: nodes[i].parents,
      })),
    });
    if (!content) return invalid;
    const doc = parseRunSheet(content);
    if (
      !doc.isRunSheet ||
      doc.errors.length ||
      doc.steps[0]?.items.length !== tasks.length ||
      doc.steps[0].items.some((item, i) => item.title !== tasks[i].title) ||
      doc.title !== title ||
      !allowed()
    )
      return invalid;
    if (!(await writeNewSheet(owner, workspacePath, content, allowed))) return invalid;
    return { success: true };
  } catch (error) {
    return {
      success: false,
      message: isConflict(error)
        ? 'This session already has a sheet or unsaved changes. Choose a different coordinator.'
        : 'Could not create the sheet. Check the project and refresh before trying again.',
    };
  }
}

// Save builder work without a coordinator. Tasks may stay unassigned.
async function saveDraft(event: IpcMainInvokeEvent, raw: unknown): Promise<SaveWorkflowDraftResult> {
  const parsed = saveDraftRequest.safeParse(raw);
  const invalid = { success: false as const, message: 'Check the workflow name and tasks. Nothing was saved.' };
  if (!parsed.success) return invalid;
  const { workspacePath, title, layout, tasks, draft, template } = parsed.data;
  const named = titleProblem(title, tasks);
  if (named) return { success: false, message: named };
  const allowed = () => resolveSenderRequestedWorkspace(event, workspacePath) === workspacePath;
  const nodes = workflowNodes(layout);
  if (!allowed() || nodes.length !== tasks.length || nodes.some((n, i) => n.id !== tasks[i].id)) return invalid;
  try {
    const { drafts } = await readWorkflowDrafts(workspacePath);
    if (draft && drafts.find((d) => d.file === draft.file)?.markdown !== draft.markdown)
      return { success: false, message: DRAFT_CHANGED };
    const items = tasks.map(({ sessionId, ...task }, i) => ({
      ...task,
      ...(sessionId ? { owner: sessionId } : {}),
      dependsOn: nodes[i].parents,
    }));
    const markdown = writeRunSheetWorkflow(draft?.markdown ?? template ?? BLANK_WORKFLOW, {
      title,
      items,
      layout: layoutToStore(layout, items),
    });
    if (!markdown || !(await ensureFolder(workspacePath, WORKFLOW_DRAFT_DIR, allowed))) return invalid;
    // Never reuse a name, even one that holds an unrelated note.
    const taken = new Set((await readdir(path.join(workspacePath, WORKFLOW_DRAFT_DIR))).map((n) => n.toLowerCase()));
    const name = slugify(title).slice(0, 60);
    let file = draft?.file ?? name + '.md';
    for (let n = 2; !draft && taken.has(file); n += 1) file = name + '-' + n + '.md';
    const receipt = await projectFiles.write(workspacePath, {
      actor: 'user',
      label: 'Save workflow',
      changes: [
        {
          path: path.join(workspacePath, WORKFLOW_DRAFT_DIR, file),
          content: markdown,
          expectedSha256: draft ? sha256(draft.markdown) : null,
        },
      ],
    });
    broadcastProjectFileWrite(workspacePath, receipt);
    return { success: true, draft: { file, markdown } };
  } catch (error) {
    if (!isConflict(error)) console.error('[runSheet] Failed to save workflow', error);
    return {
      success: false,
      message: isConflict(error) ? DRAFT_CHANGED : 'Could not save the workflow. Try again.',
    };
  }
}

// The chat gets its own copy and coordinates it. The saved workflow stays unchanged.
async function startDraft(event: IpcMainInvokeEvent, raw: unknown): Promise<MoveStepResult> {
  const parsed = startDraftRequest.safeParse(raw);
  const unavailable = { success: false as const, message: 'Session or workflow unavailable. Reopen the menu to refresh.' };
  if (!parsed.success) return unavailable;
  const { workspacePath, sessionId, file } = parsed.data;
  const allowed = () => resolveSenderRequestedWorkspace(event, workspacePath) === workspacePath;
  if (!allowed()) return unavailable;
  try {
    const owner = await getRunSheetSession(sessionId, workspacePath);
    if (!owner || owner.id !== sessionId || owner.isArchived || owner.sessionType === 'workstream') return unavailable;
    const draft = (await readWorkflowDrafts(workspacePath)).drafts.find((d) => d.file === file);
    if (!draft || !allowed()) return unavailable;
    if (!(await writeNewSheet(owner, workspacePath, draft.markdown, allowed))) return unavailable;
  } catch (error) {
    if (!isConflict(error)) console.error('[runSheet] Failed to start workflow', error);
    return {
      success: false,
      message: isConflict(error)
        ? 'This chat already has its own workflow. Start this one from another chat.'
        : 'Could not start the workflow. Try again.',
    };
  }
  return setMembership(event, { workspacePath, sessionId, coordinatorSessionId: sessionId });
}

const membershipRequest = moveRequest.pick({ workspacePath: true }).extend({
  sessionId: moveRequest.shape.coordinatorSessionId,
  coordinatorSessionId: moveRequest.shape.coordinatorSessionId.nullable(),
});

// Joining changes only the participant's metadata. The sheet, task owners
// and scheduled handoffs remain under the coordinator's control.
async function setMembership(event: IpcMainInvokeEvent, raw: unknown): Promise<MoveStepResult> {
  const parsed = membershipRequest.safeParse(raw);
  const unavailable = { success: false as const, message: 'Session or workflow unavailable. Reopen the menu to refresh.' };
  if (!parsed.success) return unavailable;
  const { workspacePath, sessionId, coordinatorSessionId } = parsed.data;
  const allowed = () => resolveSenderRequestedWorkspace(event, workspacePath) === workspacePath;
  if (!allowed()) return unavailable;
  try {
    const session = await getRunSheetSession(sessionId, workspacePath);
    if (!session || session.isArchived || session.sessionType === 'workstream') return unavailable;
    let workflowMembership: WorkflowMembership | null = null;
    if (coordinatorSessionId) {
      const owner = await getRunSheetSession(coordinatorSessionId, workspacePath);
      if (!owner || owner.isArchived || owner.sessionType === 'workstream') return unavailable;
      const { sheets } = await readProjectRunSheets(owner.worktreePath || workspacePath, [{ id: owner.id }], new Map());
      if (!sheets.length) return unavailable;
      const doc = parseRunSheet(sheets[0].markdown);
      if (!doc.isRunSheet) return unavailable;
      workflowMembership = { coordinatorSessionId, title: doc.title || owner.title || coordinatorSessionId };
    }
    if (!allowed()) return unavailable;
    const metadata = { workflowMembership };
    await AISessionsRepository.updateMetadata(sessionId, { metadata });
    for (const win of listWindowsWithProject(workspacePath)) {
      win.webContents.send('sessions:session-updated', sessionId, metadata);
    }
    return { success: true };
  } catch (error) {
    console.error('[runSheet] Failed to update workflow membership', error);
    return { success: false, message: 'Could not save the workflow. Reopen the menu to try again.' };
  }
}

export function registerRunSheetHandlers(): void {
  safeHandle(RUN_SHEET_CHANNELS.setMembership, setMembership);
  safeHandle(RUN_SHEET_CHANNELS.createWorkflow, createWorkflow);
  safeHandle(RUN_SHEET_CHANNELS.saveDraft, saveDraft);
  safeHandle(RUN_SHEET_CHANNELS.startDraft, startDraft);
  const registerEdit = (channel: string, schema: z.ZodType<AssignStepRequest | MoveStepRequest>) => {
    safeHandle(channel, async (event, raw: unknown): Promise<MoveStepResult> => {
      const parsed = schema.safeParse(raw);
      return parsed.success ? editStep(event, parsed.data) : { success: false, message: 'Invalid task edit.' };
    });
  };
  registerEdit(RUN_SHEET_CHANNELS.moveStep, moveRequest);
  registerEdit(RUN_SHEET_CHANNELS.assignStep, assignRequest);
  safeHandle(RUN_SHEET_CHANNELS.checkLog, async (event, request: RunSheetResolveRequest & { log: string }) => {
    const workspace = requireString(request?.workspacePath, 'workspacePath');
    if (resolveSenderRequestedWorkspace(event, workspace) !== workspace) return null;
    const log = requireString(request?.log, 'log');
    const sheet = await resolveRunSheet(requireString(request?.sessionId, 'sessionId'), workspace);
    if (!sheet.filePath) return null;
    // Recheck the current sheet, including the discovery service's size and symlink guards.
    const root = path.resolve(path.dirname(sheet.filePath), '../..');
    const { sheets } = await readProjectRunSheets(root, [{ id: sheet.coordinatorSessionId }], new Map());
    const referenced = sheets.some(({ markdown }) =>
      parseRunSheet(markdown).ship.some((block) => block.repos.some((repo) => repo.gate?.log === log)),
    );
    return referenced ? readCheckLog(sheet.filePath, log) : null;
  });
  safeHandle(RUN_SHEET_CHANNELS.resolve, async (_event, request: RunSheetResolveRequest) => {
    const workspacePath = requireString(request?.workspacePath, 'workspacePath');
    const sessionId = requireString(request?.sessionId, 'sessionId');
    return resolveRunSheet(sessionId, workspacePath);
  });
}
