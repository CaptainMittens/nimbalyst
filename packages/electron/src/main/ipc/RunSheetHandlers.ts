import { safeHandle } from '../utils/ipcRegistry';
import { mkdir, realpath } from 'node:fs/promises';
import yaml from 'js-yaml';
import { workflowLayout, workflowNodes } from '../../shared/visualWorkflow';
import {
  RUN_SHEET_CHANNELS,
  RUN_SHEET_DIR,
  type RunSheetResolveRequest,
  type MoveStepRequest,
  type AssignStepRequest,
  type MoveStepResult,
  type WorkflowMembership,
} from '../../shared/runSheet';
import type { IpcMainInvokeEvent } from 'electron';
import { getRunSheetSession, resolveRunSheet } from '../services/runSheet/runSheetService';
import { projectFiles, broadcastProjectFileWrite } from '../services/projectFileAccess';
import { sha256 } from '../services/ProjectFileService';
import { z } from 'zod';
import { listWindowsWithProject, resolveSenderRequestedWorkspace } from '../window/windowState';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { readCheckLog, readProjectRunSheets, runSheetPathFor } from '../services/runSheet/runSheetDiscovery';
import { parseRunSheet, moveRunSheetStep, assignRunSheetStep } from '@nimbalyst/runtime/core/runSheet';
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
const createRequest = moveRequest.pick({ workspacePath: true, coordinatorSessionId: true }).extend({
  title,
  layout: workflowLayout,
  tasks: z
    .array(
      z.object({
        id: z.string().regex(/^[-a-zA-Z0-9_]{1,64}$/),
        title,
        sessionId: moveRequest.shape.coordinatorSessionId,
      }),
    )
    .min(2)
    .max(100),
});

// The renderer supplies task data only. Derive both the file path and the
// prerequisites here so a break-off never becomes a required join by mistake.
async function createWorkflow(event: IpcMainInvokeEvent, raw: unknown): Promise<MoveStepResult> {
  const parsed = createRequest.safeParse(raw);
  const invalid = {
    success: false as const,
    message: 'Check the workflow name, tasks and local session assignments.',
  };
  if (!parsed.success) return invalid;
  const { workspacePath, coordinatorSessionId, title, layout, tasks } = parsed.data;
  // The sheet parser drops a closing '#' from a heading and reads 'null' or '~'
  // as no title. Say so up front instead of failing the read-back check.
  if (/(^|\s)#+$/.test(title))
    return { success: false, message: "The workflow name cannot end with ' #'. Remove the closing '#'." };
  if (tasks.some((t) => t.title === 'null' || t.title === '~'))
    return { success: false, message: "A task title cannot be 'null' or '~'. Use a different title." };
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
    const items = tasks.map(({ id, title, sessionId }, i) => ({
      id,
      title,
      owner: sessionId === owner.id ? 'this' : sessionId,
      ...(nodes[i].parents.length ? { dependsOn: nodes[i].parents } : {}),
    }));
    const body = yaml.dump(
      { stages: ['started', 'done'], items },
      { lineWidth: -1, noRefs: true, forceQuotes: true },
    );
    const content = ['---', 'runSheet: {}', '---', '# ' + title, '', '```steps', body.trimEnd(), '```', ''].join(
      '\n',
    );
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
    const root = owner.worktreePath || workspacePath;
    // ProjectFileService expects an existing parent. Match sheet discovery's
    // no-symlink rule at each level before creating the next directory.
    let directory = await realpath(root);
    for (const segment of RUN_SHEET_DIR.split('/')) {
      directory = path.join(directory, segment);
      try {
        await mkdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if ((await realpath(directory)) !== directory || !allowed()) return invalid;
    }
    const receipt = await projectFiles.write(root, {
      actor: 'user',
      label: 'Create workflow in Planning',
      changes: [{ path: runSheetPathFor(owner, workspacePath), content, expectedSha256: null }],
    });
    broadcastProjectFileWrite(workspacePath, receipt);
    return { success: true };
  } catch (error) {
    const conflict = ['PROJECT_FILE_CONFLICT', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '');
    return {
      success: false,
      message: conflict
        ? 'This session already has a sheet or unsaved changes. Choose a different coordinator.'
        : 'Could not create the sheet. Check the project and refresh before trying again.',
    };
  }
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
