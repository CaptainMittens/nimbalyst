import { parseRunSheet, runSheetDependencies } from '@nimbalyst/runtime/core/runSheet';
import { z } from 'zod';
import { workflowLayout, type WorkflowLayout } from './visualWorkflow';

export const HANDOFF_CHANNEL = 'ai:command-center-handoff';
export const AUTOMATION_CHANNEL = 'ai:command-center-automation';
export const HANDOFF_LIMIT = 12000;
const session = z.object({
  id: z.string().min(1),
  title: z.string(),
  provider: z.string().min(1),
  worktreeId: z.string().nullable(),
});

export const handoffRequest = z
  .object({
    workspacePath: z.string().min(1),
    source: session,
    target: session,
    task: z.object({ coordinatorSessionId: z.string().min(1), stepId: z.string().min(1) }).optional(),
    mode: z.enum(['review', 'continue']),
    note: z.string().max(HANDOFF_LIMIT),
    includeEvidence: z.boolean(),
    preview: z.string().min(1).max(HANDOFF_LIMIT),
  })
  .refine((r) => r.source.id !== r.target.id && (r.task || (!r.includeEvidence && !!r.note.trim())));

export type HandoffRequest = z.infer<typeof handoffRequest>;
export const workflowStep = z.object({ request: handoffRequest, automatic: z.boolean() });
export type WorkflowStep = z.infer<typeof workflowStep>;
export const automationRequest = z.discriminatedUnion('action', [
  workflowStep.extend({
    action: z.literal('arm'),
    persistent: z.boolean().optional(),
    layout: workflowLayout.optional(),
    titles: z.array(z.string()).optional(),
    next: z.array(workflowStep).optional(),
  }),
  z.object({ action: z.literal('restore'), workspacePath: z.string().min(1) }),
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('approve'), id: z.string(), stepId: z.string().optional() }),
  z.object({ action: z.literal('cancel'), id: z.string() }),
]);
// A renderer can show the route and open a task without receiving saved
// prompts, evidence, or any of the workflow's private validation criteria.
export interface HandoffRouteStep {
  task: string;
  stepId: string;
  coordinatorSessionId: string;
  source: string;
  sourceId: string;
  destination: string;
  destinationId: string;
  mode: HandoffRequest['mode'];
  automatic: boolean;
}
export interface HandoffWatch {
  id: string;
  persistent?: boolean;
  position?: number;
  total?: number;
  steps: HandoffRouteStep[];
  layout?: WorkflowLayout;
  acceptedIds?: string[];
  readyIds?: string[];
  queuedIds?: string[];
  titles?: string[];
  workspacePath: string;
  task: string;
  source: string;
  destination: string;
  mode: HandoffRequest['mode'];
  automatic: boolean;
  state: 'waiting' | 'ready' | 'sending' | 'queued' | 'stopped';
  message: string;
}
export type HandoffSession = HandoffRequest['source'];
export interface HandoffResult {
  success: boolean;
  uncertain?: boolean;
  cancelled?: boolean;
  message: string;
}

// Project exactly one step. Other steps, raw files, log contents and transcripts
// never become part of the queued message.
export function handoffContext(markdown: string, ref: NonNullable<HandoffRequest['task']>, sourceId: string) {
  return planningContext(markdown)(ref, sourceId);
}

export function planningContext(markdown: string) {
  const doc = parseRunSheet(markdown);
  const tasks = doc.isRunSheet && !doc.errors.length ? runSheetDependencies(doc) : [];
  const byId = new Map(tasks.map((t) => [t.step.id, t]));
  return (ref: NonNullable<HandoffRequest['task']>, sourceId: string) => {
    const matches = tasks.filter((t) => t.step.id === ref.stepId);
    if (matches.length !== 1) return null;
    const { step, state, stage, waiting } = matches[0];
    const participants = [step.owner ?? 'this', ...(step.collaborators ?? [])];
    if (!participants.some((id) => (id === 'this' ? ref.coordinatorSessionId : id) === sourceId)) return null;
    const evidence = [
      step.evidence,
      ...(step.files ?? []).map((path) => 'File · ' + path),
      ...(step.steps ?? []).map((child) => (child.done ? 'Done · ' : 'Open · ') + child.title),
      ...doc.ship.flatMap((block) =>
        block.repos
          .filter((r) => r.gate?.step === step.id)
          .map(({ repo, gate, commit }) =>
            [repo, gate?.result, gate?.summary, commit].filter(Boolean).join(' · '),
          ),
      ),
    ]
      .filter(Boolean)
      .join('\n');
    const identity = [doc.title || 'Planning', 'Step ' + step.id, step.title].filter(Boolean).join(' · ');
    const summary = [
      identity,
      [...new Set([stage ?? 'Queue', state]), step.progress !== undefined ? step.progress + '%' : null]
        .filter(Boolean)
        .join(' · '),
      waiting.length ? 'Waiting for steps ' + waiting.join(', ') : null,
    ]
      .filter(Boolean)
      .join('\n');
    // Planning hides waiting edges on accepted cards. Check the full prerequisite
    // chain before allowing that acceptance to authorize work in another session.
    const required = new Set([step.id]);
    const criteria = [];
    let ready = true;
    for (const id of required) {
      const t = byId.get(id);
      if (
        !t ||
        new Set(t.block.stages).size !== t.block.stages.length ||
        t.block.stages.includes('blocked') ||
        (t.step.stage && !t.stage && !['planned', 'blocked'].includes(t.step.stage))
      )
        return { summary, evidence, trigger: null };
      if (!t.accepted) ready = false;
      criteria.push([
        id,
        t.step.title,
        t.step.owner,
        t.step.collaborators,
        t.step.dependsOn,
        t.block.stages,
        t.acceptedAt,
      ]);
      for (const dep of t.step.dependsOn ?? []) required.add(dep);
    }
    return {
      summary,
      evidence,
      trigger: {
        title: step.title || step.id,
        prerequisitesReady: Array.from(required).every((id) => id === step.id || byId.get(id)?.accepted),
        identity,
        required: Array.from(required),
        ready,
        criteria: JSON.stringify(criteria),
        accepted: matches[0].accepted,
        canArm: !matches[0].accepted && !matches[0].issues.length,
      },
    };
  };
}

export function acceptedContext(identity: string) {
  return { summary: identity + '\nAccepted', evidence: '' };
}

// Both processes construct the same message. The host compares the preview
// again with the live session identities and the local step before admission.
export function handoffPrompt(
  request: Pick<HandoffRequest, 'source' | 'mode' | 'note' | 'includeEvidence'>,
  context?: { summary: string; evidence: string } | null,
) {
  const { source, mode, note, includeEvidence } = request;
  return [
    [
      mode === 'review' ? '[Review handoff]' : '[Continue handoff]',
      'From ' + source.title + ' (' + source.id + ')',
      mode === 'review'
        ? 'Review this work and report findings. Leave files unchanged.'
        : 'Continue this work from the recorded state. Check prerequisites before proceeding.',
    ].join('\n'),
    note.trim(),
    context && 'Planning context for reference\n' + context.summary,
    includeEvidence && context?.evidence && 'Recorded evidence for reference\n' + context.evidence,
  ]
    .filter(Boolean)
    .join('\n\n');
}
