import type { SessionMeta } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import type { RunSheetStep } from '@nimbalyst/runtime/core/runSheetTypes';
import { parseRunSheet, runSheetDependencies } from '@nimbalyst/runtime/core/runSheet';
import type { ProjectRunSheets, WorkflowDraftFile } from '../../../shared/runSheet';
import type { SessionControls } from '../../../shared/commandCenterControls';
import type { InboxRequest } from '../../../shared/commandCenterRequests';
import type { ReviewEntry } from '../../../shared/commandCenterRecap';
import type { OpenProject } from '../../store/atoms/openProjects';

export type Project = Pick<OpenProject, 'name' | 'path'>;
export const statuses = ['Needs me', 'Running', 'Review', 'Ready', 'Idle', 'Done', 'Unknown'] as const;
type Activity = (typeof statuses)[number];

export interface TaskLink {
  key: string;
  ownerKey: string;
  title: string;
  state: string;
}

export interface BoardTask extends TaskLink {
  /** Owner first, then collaborators. Never serialize a session (which links back to this task). */
  assignments: { id: string; key: string; label?: string }[];
  assignmentLock?: string;
  step: RunSheetStep;
  coordinatorSessionId: string;
  sheetTitle: string;
  expected: string;
  stages: string[];
  stage: string | null;
  acceptedAt: string;
  accepted: boolean;
  issues: string[];
  moveLock?: string;
  waiting: string[];
  prerequisites: TaskLink[];
  dependents: TaskLink[];
}

export interface BoardSession {
  key: string;
  project: Project;
  meta: SessionMeta & { controls?: SessionControls; requests?: InboxRequest[] };
  activity: Activity;
  stream?: SessionMeta;
  launcherKey?: string;
  coordinatedWorkflowTitle?: string;
  tasks: BoardTask[];
  issues: string[];
  checks: ReviewEntry['checks'];
}

export interface SavedWorkflow extends WorkflowDraftFile {
  project: Project;
  title: string;
}

export interface Snapshot {
  rows: BoardSession[];
  failed: Project[];
  partialSheets: Project[];
  drafts: SavedWorkflow[];
  runningKnown: boolean;
  updated: Date;
}

function activity(meta: SessionMeta, running: Set<string> | null): Activity {
  if (meta.hasPendingInteractivePrompt) return 'Needs me';
  if (!running) return 'Unknown';
  if (running.has(meta.id)) return 'Running';
  if (meta.phase === 'complete') return 'Done';
  if (meta.phase === 'validating') return 'Review';
  if (meta.phase === 'backlog') return 'Ready';
  return meta.remoteHostDeviceId ? 'Unknown' : 'Idle';
}

export const sessionKey = (path: string, id: string) => JSON.stringify([path, id]);

function projectRows(project: Project, list: SessionMeta[], running: Set<string> | null): BoardSession[] {
  const sessions = new Map(
    list.filter((s) => s.workspaceId === project.path && !s.isArchived).map((s) => [s.id, s]),
  );
  const rows: BoardSession[] = [];
  for (const meta of sessions.values()) {
    // List metadata omits message counts. A coordinator with children can
    // still be a real conversation. Only explicit workstreams are folders.
    if (meta.sessionType === 'workstream') continue;
    const seen = new Set([meta.id]);
    let parent = meta.parentSessionId;
    let stream: SessionMeta | undefined;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const ancestor = sessions.get(parent);
      if (ancestor?.sessionType === 'workstream') {
        stream = ancestor;
        break;
      }
      parent = ancestor?.parentSessionId ?? null;
    }
    const launcher = meta.createdBySessionId && sessions.get(meta.createdBySessionId);
    rows.push({
      key: sessionKey(project.path, meta.id),
      project,
      meta,
      stream,
      activity: activity(meta, running),
      tasks: [],
      issues: meta.recap?.error ? ['Session error'] : [],
      checks: [],
      launcherKey:
        launcher && launcher.sessionType !== 'workstream' && launcher.id !== meta.id
          ? sessionKey(project.path, launcher.id)
          : undefined,
    });
  }
  return rows;
}

export const needsAttention = (row: BoardSession) => row.activity === 'Needs me' || row.issues.length > 0;

export function attentionCount(rows: BoardSession[]) {
  return rows.reduce(
    (count, row) =>
      count +
      (row.meta.hasPendingInteractivePrompt ? row.meta.requests?.length || 1 : 0) +
      (row.issues.length ? 1 : 0),
    0,
  );
}

export function requestLane(kind: InboxRequest['kind']) {
  return kind === 'Question' || kind === 'Input' ? 'Questions' : 'Approvals';
}

export function matchesStatus(row: BoardSession, status: string): boolean {
  if (status === 'Active work') return row.activity !== 'Done' || needsAttention(row);
  if (status === 'Approvals' || status === 'Questions')
    return row.meta.requests?.some((request) => requestLane(request.kind) === status) ?? false;
  if (status === 'Needs me') return needsAttention(row);
  if (status === 'Blocked') return row.issues.length > 0 || row.tasks.some((t) => t.issues.length);
  if (status === 'Queue paused') return !!row.meta.controls?.queuePaused;
  if (status === 'Waiting') return isWaiting(row);
  return !status || status === row.activity;
}

/**
 * One rule for "Waiting". The "N waiting" tile, the Status filter and the card
 * label all call it, so their counts and words agree. A session waits only when
 * every open task waits: a queued future step does not put a working session
 * on hold.
 */
export function isWaiting(row: BoardSession): boolean {
  return (
    row.activity !== 'Done' &&
    row.activity !== 'Needs me' &&
    row.tasks.some((t) => !t.accepted && t.waiting.length > 0) &&
    row.tasks.every((t) => t.accepted || t.waiting.length > 0) &&
    !matchesStatus(row, 'Blocked') &&
    !row.meta.controls?.queuePaused
  );
}

// Choose one card per source step across workstreams. Filtering out an owner
// keeps the step visible through the first matching collaborator.
export function taskRepresentatives(rows: BoardSession[]) {
  const result = new Map<string, BoardSession>();
  for (const row of rows)
    for (const task of row.tasks) {
      if (task.ownerKey === row.key || !result.has(task.key)) result.set(task.key, row);
    }
  return result;
}

// Resolve owner IDs within this project and prerequisite IDs within one sheet.
// An unavailable owner leaves the work visible on the coordinator's card.
function attachPlans(rows: BoardSession[], plans?: ProjectRunSheets) {
  const sessions = new Map(rows.map((row) => [row.meta.id, row]));
  const owners = new Map(rows.map((row) => [row.key, row]));
  let incomplete = plans?.incomplete ?? false;
  for (const { coordinatorSessionId, markdown } of plans?.sheets ?? []) {
    const coordinator = sessions.get(coordinatorSessionId);
    if (!coordinator) continue;
    try {
      const doc = parseRunSheet(markdown);
      if (!doc.isRunSheet || doc.errors.length) incomplete = true;
      if (!doc.isRunSheet) continue;
      coordinator.coordinatedWorkflowTitle = doc.title || coordinator.meta.title;
      const byId = new Map<string, BoardTask | null>();
      const occurrences = new Map<string, number>();
      const tasks = runSheetDependencies(doc).map(
        ({ step, issues, waiting, state, block, stage, acceptedAt, accepted, moveLock }) => {
          const occurrence = occurrences.get(step.id) ?? 0;
          occurrences.set(step.id, occurrence + 1);
          const ids = new Set(
            (step.owner ? [step.owner, ...(step.collaborators ?? [])] : []).map((id) =>
              id === 'this' ? coordinatorSessionId : id,
            ),
          );
          const assignments = Array.from(ids, (id) => {
            const session = sessions.get(id);
            return {
              id,
              key: sessionKey(coordinator.project.path, id),
              label:
                session && !session.meta.remoteHostDeviceId
                  ? session.meta.title + ' · ' + session.meta.provider
                  : undefined,
            };
          });
          const participants = assignments.flatMap((a) => (a.label ? [sessions.get(a.id)!] : []));
          const row = participants[0] ?? coordinator;
          const title =
            (step.title || step.id) + (assignments.length && !assignments[0].label ? ' (owner unavailable)' : '');
          const task: BoardTask = {
            assignments,
            assignmentLock: doc.errors.length
              ? 'Fix the incomplete run sheet first'
              : issues.find((issue) => issue.startsWith('Duplicate step ID')),
            key: JSON.stringify([coordinator.key, step.id, occurrence]),
            step,
            coordinatorSessionId,
            sheetTitle: doc.title || coordinator.meta.title,
            expected: markdown,
            stages: block.stages,
            stage,
            acceptedAt,
            accepted,
            issues,
            moveLock,
            ownerKey: row.key,
            title,
            state,
            prerequisites: [],
            dependents: [],
            waiting: [],
          };
          byId.set(step.id, byId.has(step.id) ? null : task);
          row.issues.push(...issues.map((issue) => title + ' · ' + issue));
          for (const participant of participants.length ? participants : [coordinator])
            participant.tasks.push(task);
          return { task, step, waiting: new Set(waiting) };
        },
      );
      for (const { task, step, waiting } of tasks) {
        for (const id of step.dependsOn ?? []) {
          const prerequisite = byId.get(id);
          if (!prerequisite) continue;
          if (waiting.has(id)) task.waiting.push(prerequisite.title);
          task.prerequisites.push(linkTo(prerequisite));
          prerequisite.dependents.push(linkTo(task));
        }
      }
      for (const { repo, gate } of doc.ship.flatMap((block) => block.repos)) {
        if (!gate) continue;
        const task = gate.step ? byId.get(gate.step) : undefined;
        const owner = (task && owners.get(task.ownerKey)) || coordinator;
        owner.checks.push({
          key: JSON.stringify([coordinatorSessionId, repo, gate.step]),
          repo,
          result: gate.result,
          at: gate.at,
          summary: gate.summary,
        });
        if (gate?.result === 'red' && (!gate.step || !byId.has(gate.step))) {
          coordinator.issues.push('Failed check · ' + repo + ' · ' + (gate.summary || 'See the run sheet'));
        }
      }
    } catch {
      incomplete = true;
    }
  }
  return incomplete;
}

function linkTo({ key, ownerKey, title, state }: TaskLink): TaskLink {
  return { key, ownerKey, title, state };
}

async function runningIds() {
  try {
    const result = await window.electronAPI.sessionState.getRunningSessionIds();
    return result.success ? new Set(result.sessionIds) : null;
  } catch {
    return null;
  }
}

export async function readCommandCenter(projects: Project[], previous?: Snapshot): Promise<Snapshot> {
  const api = window.electronAPI;
  const [lists, running] = await Promise.all([
    Promise.allSettled(
      projects.map(async (project) => {
        const result = await api.invoke('sessions:list', project.path, {
          includeArchived: false,
          includeUncommittedCounts: false,
          includeRunSheets: true,
          includeDailyUsage: true,
          includeControls: true,
          includeRequests: true,
          includeRecap: true,
        });
        if (!result?.success || !Array.isArray(result.sessions)) throw new Error('Session list unavailable');
        return {
          sessions: result.sessions as SessionMeta[],
          plans: result.runSheets as ProjectRunSheets | undefined,
        };
      }),
    ),
    runningIds(),
  ]);
  const refreshed = new Set(projects.map((p) => p.path));
  const failed = previous?.failed.filter((p) => !refreshed.has(p.path)) ?? [];
  const partialSheets = previous?.partialSheets.filter((p) => !refreshed.has(p.path)) ?? [];
  const drafts = previous?.drafts.filter((d) => !refreshed.has(d.project.path)) ?? [];
  const rows = lists.flatMap((list, index) => {
    const project = projects[index];
    if (list.status === 'fulfilled') {
      const rows = projectRows(project, list.value.sessions, running);
      if (attachPlans(rows, list.value.plans)) partialSheets.push(project);
      for (const draft of list.value.plans?.drafts ?? [])
        drafts.push({ ...draft, project, title: parseRunSheet(draft.markdown).title || draft.file });
      return rows;
    }
    failed.push(project);
    drafts.push(...(previous?.drafts.filter((d) => d.project.path === project.path) ?? []));
    return [];
  });
  // Running IDs cover this whole window, even for a one-project metadata read.
  const order = new Map<string, number>();
  previous?.rows.forEach((row, index) => {
    order.set(row.key, index);
    if (refreshed.has(row.project.path)) return;
    const next = activity(row.meta, running);
    rows.push(next === row.activity ? row : { ...row, activity: next });
  });
  // Keep map edges and project groups in place as individual cards change lanes.
  rows.sort(
    (a, b) =>
      (order.get(a.key) ?? order.size) - (order.get(b.key) ?? order.size) ||
      statuses.indexOf(a.activity) - statuses.indexOf(b.activity) ||
      b.meta.updatedAt - a.meta.updatedAt,
  );
  drafts.sort((a, b) => a.title.localeCompare(b.title));
  return { rows, failed, partialSheets, drafts, runningKnown: running !== null, updated: new Date() };
}
