import { safeHandle } from '../utils/ipcRegistry';
import {
  RUN_SHEET_CHANNELS,
  type RunSheetResolveRequest,
  type MoveStepRequest,
  type AssignStepRequest,
  type MoveStepResult,
} from '../../shared/runSheet';
import type { IpcMainInvokeEvent } from 'electron';
import { getRunSheetSession, resolveRunSheet } from '../services/runSheet/runSheetService';
import { projectFiles, broadcastProjectFileWrite } from '../services/projectFileAccess';
import { sha256 } from '../services/ProjectFileService';
import { z } from 'zod';
import { resolveSenderRequestedWorkspace } from '../window/windowState';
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

export function registerRunSheetHandlers(): void {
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
